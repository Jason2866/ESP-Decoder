import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { findEspIdfBuilds } from './espIdfIntegration';
import { core as pioCore, installer as pioInstaller, project as pioProject } from 'pioarduino-node-helpers';
import { KNOWN_CHIPS, chipArch, detectElfArch, ChipArch } from './chipTargets';

/**
 * Detected PlatformIO environment with ELF and tool paths.
 */
export interface PioEnvironment {
  /** Configured PlatformIO environment name (shared by its ELF variants). */
  environmentName: string;
  /** Display label used when selecting a specific ELF. */
  name: string;
  elfPath: string;
  toolPath?: string;
  targetArch?: string;
  romElfPath?: string;
}

export type ElfSelectionSource = 'pio' | 'esp-idf' | 'file';

// ---------------------------------------------------------------------------
// PlatformIO INI parsing (ported from esp-exception-decoder)
// ---------------------------------------------------------------------------

type Sections = Record<string, Record<string, string>>;

/** Minimal INI parser for platformio.ini (handles multi-line values) */
function parsePlatformioIni(content: string): Sections {
  const sections: Sections = {};
  let currentSection: string | undefined;
  let lastKey: string | undefined;
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }
    const sectionMatch = trimmed.match(/^\[(.+)\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      sections[currentSection] = sections[currentSection] ?? {};
      lastKey = undefined;
      continue;
    }
    if (currentSection) {
      // Continuation line: starts with whitespace
      if (lastKey && /^\s/.test(rawLine) && !/^\S/.test(rawLine)) {
        sections[currentSection][lastKey] += '\n' + trimmed;
        continue;
      }
      const kvMatch = trimmed.match(/^([^=]+)=(.*)$/);
      if (kvMatch) {
        const key = kvMatch[1].trim();
        const value = kvMatch[2].trim();
        sections[currentSection][key] = value;
        lastKey = key;
      }
    }
  }
  return sections;
}

// ---------------------------------------------------------------------------
// extra_configs handling
// ---------------------------------------------------------------------------

function mergeSections(target: Sections, source: Sections): void {
  for (const [sectionName, props] of Object.entries(source)) {
    if (!target[sectionName]) {
      target[sectionName] = {};
    }
    Object.assign(target[sectionName], props);
  }
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const withWildcards = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${withWildcards}$`);
}

function isGlobPattern(value: string): boolean {
  return /[*?\[\]]/.test(value);
}

function resolveExtraConfigPaths(projectPath: string, rawEntries: string[]): string[] {
  const resolved: string[] = [];
  for (const entry of rawEntries) {
    if (!entry) {
      continue;
    }
    if (isGlobPattern(entry)) {
      const globDir = path.resolve(projectPath, path.dirname(entry));
      const globBase = path.basename(entry);
      const regex = globToRegex(globBase);
      try {
        const dirEntries = fs.readdirSync(globDir);
        for (const name of dirEntries.sort()) {
          if (regex.test(name)) {
            resolved.push(path.join(globDir, name));
          }
        }
      } catch {
        // ignore
      }
    } else {
      resolved.push(path.resolve(projectPath, entry));
    }
  }
  return resolved;
}

function parseExtraConfigsValue(value: string): string[] {
  return value
    .split(/\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function mergeExtraConfigs(projectPath: string, sections: Sections): void {
  const pioSection = sections['platformio'];
  if (!pioSection?.['extra_configs']) {
    return;
  }

  const rawEntries = parseExtraConfigsValue(pioSection['extra_configs']);
  const configPaths = resolveExtraConfigPaths(projectPath, rawEntries);

  for (const configPath of configPaths) {
    try {
      const content = fs.readFileSync(configPath, 'utf8');
      const extraSections = parsePlatformioIni(content);
      mergeSections(sections, extraSections);
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// ${section.key} variable interpolation
// ---------------------------------------------------------------------------

const MAX_INTERPOLATION_DEPTH = 10;

function interpolateVariables(sections: Sections): void {
  const variablePattern = /\$\{([^}]+)\}/g;

  function resolve(value: string, depth: number, visited: Set<string>): string {
    if (depth > MAX_INTERPOLATION_DEPTH) {
      return value;
    }
    return value.replace(variablePattern, (match, ref: string) => {
      const dotIndex = ref.indexOf('.');
      if (dotIndex < 0) {
        return match;
      }
      const sectionName = ref.slice(0, dotIndex);
      const keyName = ref.slice(dotIndex + 1);
      const refKey = `${sectionName}.${keyName}`;
      if (visited.has(refKey)) {
        return match;
      }
      const section = sections[sectionName];
      if (!section || !(keyName in section)) {
        return match;
      }
      visited.add(refKey);
      return resolve(section[keyName], depth + 1, new Set(visited));
    });
  }

  for (const props of Object.values(sections)) {
    for (const [key, value] of Object.entries(props)) {
      if (value.includes('${')) {
        props[key] = resolve(value, 0, new Set());
      }
    }
  }
}

// ---------------------------------------------------------------------------
// extends handling
// ---------------------------------------------------------------------------

function resolveExtends(
  sectionName: string,
  sections: Sections,
  visited = new Set<string>()
): Record<string, string> {
  if (visited.has(sectionName)) {
    return {};
  }
  visited.add(sectionName);

  const section = sections[sectionName];
  if (!section) {
    return {};
  }

  let result: Record<string, string> = {};
  const extendsValue = section['extends'];
  if (extendsValue) {
    const parents = extendsValue.split(',').map((s) => s.trim());
    for (const parent of parents) {
      result = { ...result, ...resolveExtends(parent, sections, visited) };
    }
  }
  return { ...result, ...section };
}

// ---------------------------------------------------------------------------
// Environment parsing
// ---------------------------------------------------------------------------

interface ParsedEnv {
  name: string;
  board: string;
  platform: string;
}

function parseEnvironments(sections: Sections): ParsedEnv[] {
  const baseEnv = sections['env'] ?? {};
  const envs: ParsedEnv[] = [];
  let hasNamedEnvs = false;

  for (const [sectionName] of Object.entries(sections)) {
    if (!sectionName.startsWith('env:')) {
      continue;
    }
    hasNamedEnvs = true;
    const envName = sectionName.slice(4);
    const resolved = resolveExtends(sectionName, sections);
    const merged = { ...baseEnv, ...resolved };
    const platform = merged['platform'] ?? '';
    const board = merged['board'] ?? '';
    if (!board) {
      continue;
    }
    envs.push({ name: envName, platform, board });
  }

  if (!hasNamedEnvs && baseEnv['board']) {
    envs.push({
      name: 'default',
      platform: baseEnv['platform'] ?? '',
      board: baseEnv['board'],
    });
  }

  return envs;
}

// ---------------------------------------------------------------------------
// Chip / architecture detection
// ---------------------------------------------------------------------------

/**
 * Get the raw chip name (e.g. "esp32c3") from a board.
 * Used for ROM ELF lookup. Sorted by key length descending so
 * "esp32s3" matches before "esp32".
 */
function getChipName(boardName: string | undefined, workspaceFolder?: string, coreDir?: string): string | undefined {
  // KNOWN_CHIPS is pre-sorted longest-first so 'esp32s31' matches before 'esp32s3'.
  const sortedKeys = KNOWN_CHIPS;

  if (boardName) {
    const mcu = readBoardMcu(boardName, workspaceFolder, coreDir);
    if (mcu) {
      const mcuNorm = mcu.toLowerCase().replace(/[-_]/g, '');
      for (const key of sortedKeys) {
        if (mcuNorm.includes(key)) {
          return key;
        }
      }
    }
    // Board JSON missing or unreadable: env names and board IDs often embed
    // the chip themselves ('esp32c3-devkitm-1', 'esp32dev'). Matching the
    // name is weaker evidence than the MCU field but better than guessing.
    const nameNorm = boardName.toLowerCase().replace(/[-_]/g, '');
    for (const key of sortedKeys) {
      if (nameNorm.includes(key)) {
        return key;
      }
    }
  }
  // No chip evidence at all — callers fall back to the firmware ELF's
  // e_machine for the arch family instead of assuming ESP32/Xtensa.
  return undefined;
}

/**
 * Find ROM ELF file for a given chip from PlatformIO's tool-esp-rom-elfs package.    
 * Mirrors filter_exception_decoder.py's find_rom_elf() logic.
 */
function findRomElf(packagesDir: string, chipName: string): string | undefined {
  const romElfsDir = path.join(packagesDir, 'tool-esp-rom-elfs');
  if (!fs.existsSync(romElfsDir)) {
    return undefined;
  }

  try {
    const entries = fs.readdirSync(romElfsDir);
    const patterns = [
      new RegExp(`^${chipName}_rev\\d+_rom\\.elf$`),
      new RegExp(`^${chipName}_rev\\d+\\.elf$`),
      new RegExp(`^${chipName}.*_rom\\.elf$`),
      new RegExp(`^${chipName}.*\\.elf$`),
    ];

    const matches: string[] = [];
    for (const pattern of patterns) {
      for (const entry of entries) {
        if (pattern.test(entry) && !matches.includes(entry)) {
          matches.push(entry);
        }
      }
    }

    if (matches.length === 0) {
      return undefined;
    }

    // Sort by revision number (lowest first for max compatibility)
    matches.sort((a, b) => {
      const revA = a.match(/_rev(\d+)/);
      const revB = b.match(/_rev(\d+)/);
      return (revA ? parseInt(revA[1]) : 1e9) - (revB ? parseInt(revB[1]) : 1e9);
    });

    return path.join(romElfsDir, matches[0]);
  } catch {
    return undefined;
  }
}

function getPioCoreDir(): string | undefined {
  try {
    const coreDir = pioCore.getCoreDir();
    if (coreDir && fs.existsSync(coreDir)) {
      return coreDir;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export function getPioPackagesDir(projectCoreDir?: string): string | undefined {
  const coreDir = projectCoreDir ?? getPioCoreDir();
  if (!coreDir) {
    return undefined;
  }
  const packagesDir = path.join(coreDir, 'packages');
  return fs.existsSync(packagesDir) ? packagesDir : undefined;
}

function readBoardMcu(boardName: string, workspaceFolder?: string, projectCoreDir?: string): string | undefined {
  const boardsDirs: string[] = [];

  // Project-local boards directory
  if (workspaceFolder) {
    boardsDirs.push(path.join(workspaceFolder, 'boards'));
  }

  // PlatformIO/pioarduino core boards directory (project core_dir takes precedence)
  const coreDir = projectCoreDir ?? getPioCoreDir();
  if (coreDir) {
    boardsDirs.push(path.join(coreDir, 'boards'));
    // Also check inside platforms for board definitions
    const platformsDir = path.join(coreDir, 'platforms');
    if (fs.existsSync(platformsDir)) {
      try {
        for (const plat of fs.readdirSync(platformsDir, { withFileTypes: true })) {
          if (plat.isDirectory()) {
            boardsDirs.push(path.join(platformsDir, plat.name, 'boards'));
          }
        }
      } catch {
        // ignore
      }
    }
  }

  for (const dir of boardsDirs) {
    const boardJson = path.join(dir, boardName + '.json');
    if (fs.existsSync(boardJson)) {
      try {
        const data = JSON.parse(fs.readFileSync(boardJson, 'utf8'));
        const mcu = data?.build?.mcu;
        if (typeof mcu === 'string' && mcu) {
          return mcu;
        }
      } catch {
        // ignore parse errors
      }
    }
  }

  return undefined;
}

/**
 * Ordered Xtensa GDB binary names, most generic last. A chip-specific name
 * (e.g. xtensa-esp32s3-elf-gdb) is tried before these.
 */
const XTENSA_GDB_NAMES = [
  'xtensa-esp-elf-gdb',
  'xtensa-esp32-elf-gdb',
  'xtensa-esp32s3-elf-gdb',
  'xtensa-esp32s2-elf-gdb',
  'xtensa-lx106-elf-gdb',
];

/**
 * Find a GDB binary in PlatformIO/pioarduino package directories.
 *
 * RISC-V: any riscv32 toolchain package providing riscv32-esp-elf-gdb
 *         (tool-riscv32-esp-elf-gdb, toolchain-riscv32-esp, ...).
 * Xtensa:  any xtensa tool(-chain) package providing a xtensa-*-elf-gdb
 *         binary (tool-xtensa-esp-elf-gdb, toolchain-xtensa-*, toolchain-xtensa
 *         for ESP8266 lx106, ...). A chip-specific binary is preferred when
 *         chipName is known.
 *
 * Shared by PlatformIO environment detection and crashDecoder's fallback
 * auto-detection.
 */
export function findPioGdbToolPath(
  packagesDir: string,
  arch: ChipArch,
  chipName?: string,
): string | undefined {
  const ext = process.platform === 'win32' ? '.exe' : '';

  let pkgDirs: string[] = [];
  /** Chip-specific binary names, checked across all packages first. */
  const preferredNames: string[] = [];
  /** Generic binary names, checked in package-priority order. */
  let genericNames: string[] = [];
  /** Prefix used to prefer chip-matching gdb binaries in the fallback scan. */
  let chipPrefix: string | undefined;
  const isEsp8266 = chipName?.toLowerCase() === 'esp8266';

  if (arch === 'riscv') {
    pkgDirs = listPackageDirs(packagesDir, /riscv32/);
    genericNames = [`riscv32-esp-elf-gdb${ext}`];
  } else {
    pkgDirs = listPackageDirs(packagesDir, /^(tool|toolchain)-xtensa/);
    const chipHint = isEsp8266 ? 'lx106' : chipName;
    if (chipHint) {
      preferredNames.push(`xtensa-${chipHint}-elf-gdb${ext}`);
      chipPrefix = `xtensa-${chipHint}-`;
    }
    genericNames = XTENSA_GDB_NAMES
      .filter((name) => isEsp8266 || name !== 'xtensa-lx106-elf-gdb')
      .map((n) => n + ext);
  }

  // Chip-specific binaries take precedence across all matching packages.
  for (const name of preferredNames) {
    if (!isEsp8266 && /^xtensa-lx106-elf-gdb(?:\.exe)?$/i.test(name)) {
      continue;
    }
    for (const pkgDir of pkgDirs) {
      const candidate = path.join(packagesDir, pkgDir, 'bin', name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  // Generic names keep the package priority (package dir outer, name inner).
  for (const pkgDir of pkgDirs) {
    const binDir = path.join(packagesDir, pkgDir, 'bin');
    for (const name of genericNames) {
      const candidate = path.join(binDir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  // Fallback: scan bin dirs of matching packages for any arch-appropriate gdb,
  // applying the same ordering — chip-matching binaries before generic ones.
  const gdbPattern = arch === 'riscv'
    ? /^riscv32-.*-elf-gdb(\.exe)?$/
    : /^xtensa-.*-elf-gdb(\.exe)?$/;
  const scan = (predicate: (entry: string) => boolean): string | undefined => {
    for (const pkgDir of pkgDirs) {
      const binDir = path.join(packagesDir, pkgDir, 'bin');
      try {
        for (const entry of fs.readdirSync(binDir)) {
          if (predicate(entry)) {
            return path.join(binDir, entry);
          }
        }
      } catch { /* bin dir missing or unreadable */ }
    }
    return undefined;
  };

  const allowedGdb = (entry: string): boolean =>
    gdbPattern.test(entry) && (isEsp8266 || !/^xtensa-lx106-elf-gdb(?:\.exe)?$/i.test(entry));

  if (chipPrefix) {
    const chipMatch = scan((entry) => entry.startsWith(chipPrefix) && allowedGdb(entry));
    if (chipMatch) {
      return chipMatch;
    }
  }
  return scan(allowedGdb);
}

/**
 * List package directory names under packagesDir matching a pattern,
 * with dedicated GDB packages preferred over full toolchains.
 */
function listPackageDirs(packagesDir: string, pattern: RegExp): string[] {
  try {
    return fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && pattern.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => {
        const aGdb = a.includes('gdb') ? 0 : 1;
        const bGdb = b.includes('gdb') ? 0 : 1;
        return aGdb - bGdb || a.localeCompare(b);
      });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// ELF file discovery helpers
// ---------------------------------------------------------------------------

/**
+ * Expand a PlatformIO path value without requiring it to exist.
+ */
function normalizePioPath(value: string, workspaceFolder: string): string {
  let expanded = value.replace(/\$\{sysenv\.([^}]+)\}/g, (_: string, varName: string) =>
    process.env[varName] ?? ''
  );

  expanded = expanded.replace(/\$\{PROJECT_DIR\}/g, workspaceFolder);

  if (expanded.startsWith('~')) {
    expanded = os.homedir() + expanded.slice(1);
  }

  return path.resolve(workspaceFolder, expanded);
}

/**
 * Expand a PlatformIO path value and return it only when it exists.
 */
function expandPioPath(value: string | undefined, workspaceFolder: string): string | undefined {
  if (!value) {
    return undefined;
  }

  const resolved = normalizePioPath(value, workspaceFolder);
  return fs.existsSync(resolved) ? resolved : undefined;
}

/**
 * Find all .elf files in a directory, excluding common non-firmware files.
 */
function findElfFilesInDir(dir: string, projectName?: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }

  const excluded = new Set(['bootloader.elf', 'partition-table.elf']);
  const candidates: string[] = [];

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.elf')) {
        continue;
      }
      if (excluded.has(entry.name)) {
        continue;
      }
      candidates.push(path.join(dir, entry.name));
    }
  } catch {
    return [];
  }

  // Prioritize firmware.elf and project-named .elf files
  candidates.sort((a, b) => {
    const aName = path.basename(a);
    const bName = path.basename(b);
    
    if (aName === 'firmware.elf') return -1;
    if (bName === 'firmware.elf') return 1;
    
    if (projectName) {
      if (aName === `${projectName}.elf`) return -1;
      if (bName === `${projectName}.elf`) return 1;
    }
    
    return aName.localeCompare(bName);
  });

  return candidates;
}

/**
 * Get the project name from platformio.ini [platformio] section.
 */
function getProjectName(workspaceFolder: string, sections?: Sections): string | undefined {
  if (sections) {
    return sections['platformio']?.['name'];
  }

  const platformIniPath = path.join(workspaceFolder, 'platformio.ini');
  if (!fs.existsSync(platformIniPath)) {
    return undefined;
  }

  try {
    const content = fs.readFileSync(platformIniPath, 'utf8');
    const parsedSections = parsePlatformioIni(content);
    return parsedSections['platformio']?.['name'];
  } catch {
    return undefined;
  }
}

/**
 * Resolve the build directory for a PlatformIO project.
 * Respects configured and environment-overridden build/workspace directories,
 * then falls back to the default .pio/build directory.
 */
async function resolveBuildDir(workspaceFolder: string, sections: Sections): Promise<string | undefined> {
  const buildDirValue = sections['platformio']?.['build_dir'];
  const workspaceDirValue = sections['platformio']?.['workspace_dir'];

  // Let PlatformIO expand its built-in variables (including both forms of
  // $PROJECT_HASH) in the selected build path.
  const selectedBuildPathValue = buildDirValue || workspaceDirValue;
  if (selectedBuildPathValue && /\$(?:PROJECT_HASH|\{PROJECT_HASH\})/.test(selectedBuildPathValue)) {
    try {
      await ensurePioCoreInitialized();
      const script = [
        'import json',
        'from platformio.public import ProjectConfig',
        'config = ProjectConfig()',
        'print(json.dumps(config.get("platformio", "build_dir")))',
      ].join('\n');
      const output = await pioCore.getCorePythonCommandOutput(['-c', script], { projectDir: workspaceFolder });
      const resolved = JSON.parse(output.trim());
      if (typeof resolved === 'string' && resolved) {
        return path.isAbsolute(resolved) ? resolved : path.resolve(workspaceFolder, resolved);
      }
    } catch {
      // Do not guess a path when PlatformIO cannot expand its built-in variables.
    }
    return undefined;
  }
  
  if (buildDirValue) {
    return normalizePioPath(buildDirValue, workspaceFolder);
  }

  // PlatformIO defaults build_dir to <workspace_dir>/build. The workspace
  // directory can be overridden globally or in [platformio].
  if (workspaceDirValue) {
    return path.join(normalizePioPath(workspaceDirValue, workspaceFolder), 'build');
  }
  
  // Default PlatformIO build directory
  return path.join(workspaceFolder, '.pio', 'build');
}

let pioCoreInitialization: Promise<void> | undefined;

/**
 * Initialize this bundled helper instance from the installed PIO Core.
 * Another extension's helper instance has separate module state, so it cannot
 * initialize this copy for us.
 */
async function ensurePioCoreInitialized(): Promise<void> {
  try {
    await pioCore.getCorePythonExe();
    return;
  } catch {
    // Load the installed Core state below.
  }

  if (!pioCoreInitialization) {
    const configuredBuiltin = vscode.workspace
      .getConfiguration('pioarduino-ide')
      .get<boolean | undefined>('useBuiltinPIOCore');
    const useBuiltinPIOCore = configuredBuiltin ?? fs.existsSync(path.join(pioCore.getCoreDir(), 'penv'));
    const stage = new pioInstaller.pioarduinoCoreStage({}, () => {}, {
      useBuiltinPIOCore,
      disableAutoUpdates: true,
      // loadCoreState calls whereIsPython() which reads this status even when
      // prompt=false, so provide the status constant without enabling prompts.
      pythonPrompt: { STATUS_TRY_AGAIN: 0 },
    });

    pioCoreInitialization = stage.loadCoreState().then(() => undefined).catch((error: unknown) => {
      pioCoreInitialization = undefined;
      throw error;
    });
  }

  await pioCoreInitialization;
}

/** platformio.ini with extra_configs merged and ${section.key} references resolved. */
export function readPlatformioSections(workspaceFolder: string): Sections | undefined {
  const platformIniPath = path.join(workspaceFolder, 'platformio.ini');
  if (!fs.existsSync(platformIniPath)) {
    return undefined;
  }

  const content = fs.readFileSync(platformIniPath, 'utf8');
  const sections = parsePlatformioIni(content);
  mergeExtraConfigs(workspaceFolder, sections);
  // Apply environment overrides before interpolation so options that refer to
  // platformio.workspace_dir or platformio.build_dir use the effective value.
  const platformio = sections['platformio'] ?? (sections['platformio'] = {});
  if (process.env.PLATFORMIO_WORKSPACE_DIR) {
    platformio['workspace_dir'] = process.env.PLATFORMIO_WORKSPACE_DIR;
  }
  if (process.env.PLATFORMIO_BUILD_DIR) {
    platformio['build_dir'] = process.env.PLATFORMIO_BUILD_DIR;
  }
  interpolateVariables(sections);
  return sections;
}

/**
 * Resolve the project's effective PlatformIO build directory. This is also
 * used to watch custom/external workspace directories for newly built ELFs.
 */
export async function getPioBuildDir(workspaceFolder: string): Promise<string | undefined> {
  const sections = readPlatformioSections(workspaceFolder);
  if (!sections) {
    return undefined;
  }
  return await resolveBuildDir(workspaceFolder, sections);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Read the `monitor_speed` value for the given PlatformIO environment using
 * the ProjectConfig API from pioarduino-node-helpers.
 * Returns `undefined` when PIO Core is unavailable, the key is absent, or
 * the env is not found in the project config.
 */
export async function getMonitorBaudRate(projectPath: string): Promise<number | undefined> {
  try {
    const config = new pioProject.ProjectConfig(projectPath);
    await config.read();
    return config.getEnvMonitorSpeed(config.defaultEnv());
  } catch {
    // PIO Core not available or project not configured — ignore
  }
  return undefined;
}

/**
 * Find PlatformIO build environments in the workspace.
 * Uses the full INI parser with extra_configs, extends, and variable
 * interpolation support. Searches for all .elf files in build directories,
 * not just firmware.elf, to support non-standard PlatformIO setups.
 */
export async function findPioEnvironments(workspaceFolder: string): Promise<PioEnvironment[]> {
  const envs: PioEnvironment[] = [];

  // Parse all environments from platformio.ini (+ extra_configs)
  const sections = readPlatformioSections(workspaceFolder);
  if (!sections) {
    return envs;
  }
  
  const parsedEnvs = parseEnvironments(sections);
  const coreDir = expandPioPath(sections['platformio']?.['core_dir'], workspaceFolder);
  
  const parsedEnvMap = new Map(parsedEnvs.map((e) => [e.name, e]));
  const projectName = getProjectName(workspaceFolder, sections);
  
  // Resolve build directory (supports custom build_dir)
  const pioBuildDir = await resolveBuildDir(workspaceFolder, sections);
  if (!pioBuildDir) {
    return envs;
  }

  if (!fs.existsSync(pioBuildDir)) {
    return envs;
  }

  const entries = fs.readdirSync(pioBuildDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const envName = entry.name;
    const envBuildDir = path.join(pioBuildDir, envName);
    
    // Find all .elf files in the environment's build directory
    const elfFiles = findElfFilesInDir(envBuildDir, projectName);
    
    if (elfFiles.length === 0) {
      continue;
    }

    // Use the parsed board info if available, otherwise fall back to env name
    const parsed = parsedEnvMap.get(envName);
    const board = parsed?.board;

    const chipName = getChipName(board || envName, workspaceFolder, coreDir);
    // The firmware ELF's e_machine is authoritative for the arch family —
    // an unreadable board definition must not default to ESP32/Xtensa and
    // select the wrong GDB for RISC-V builds. Each selectable ELF is
    // classified from its own header; board detection is the fallback.
    const packagesDir = getPioPackagesDir(coreDir);
    const riscvHint = /riscv/i.test(parsed?.platform ?? '');
    const toolPathByArch = new Map<string, string | undefined>();
    const gdbForArch = (arch: ChipArch | undefined): string | undefined => {
      if (!packagesDir) {
        return undefined;
      }
      const key = arch ?? 'unknown';
      if (!toolPathByArch.has(key)) {
        let found: string | undefined;
        if (arch) {
          found = findPioGdbToolPath(packagesDir, arch, chipName);
        } else {
          // Arch unknown even after ELF/board detection: probe both
          // toolchain families instead of assuming Xtensa — a RISC-V-only
          // installation must not be missed. The platform string breaks
          // ties when it names the family ('espressif32_riscv', ...).
          const order: ChipArch[] = riscvHint
            ? ['riscv', 'xtensa']
            : ['xtensa', 'riscv'];
          for (const probe of order) {
            found = findPioGdbToolPath(packagesDir, probe, chipName);
            if (found) {
              break;
            }
          }
        }
        toolPathByArch.set(key, found);
      }
      return toolPathByArch.get(key);
    };
    const romElfPath =
      packagesDir && chipName ? findRomElf(packagesDir, chipName) : undefined;

    // Create an entry for each .elf file found
    for (let i = 0; i < elfFiles.length; i++) {
      const elfPath = elfFiles[i]!;
      const elfName = path.basename(elfPath, '.elf');
      const targetArch =
        (detectElfArch(elfPath) ?? (chipName ? chipArch(chipName) : undefined));

      // First .elf gets the standard name, others get suffixed
      const displayName = i === 0 ? envName : `${envName}:${elfName}`;

      envs.push({
        environmentName: envName,
        name: displayName,
        elfPath,
        toolPath: gdbForArch(targetArch),
        targetArch,
        romElfPath,
      });
    }
  }

  return envs;
}

/**
 * Let user select a PIO environment or manually pick an ELF.
 */
export async function selectElfFile(
  workspaceFolder: string | undefined,
  currentElfPath?: string
): Promise<{ elfPath: string; toolPath?: string; targetArch?: string; romElfPath?: string; source: ElfSelectionSource } | undefined> {
  type ElfPickItem = vscode.QuickPickItem & {
    elfPath?: string;
    toolPath?: string;
    targetArch?: string;
    romElfPath?: string;
    action?: string;
    source?: ElfSelectionSource;
  };
  const items: ElfPickItem[] = [];

  // Auto-detect from PlatformIO
  let currentMatchedByPio = false;
  let currentMatchedByEspIdf = false;
  if (workspaceFolder) {
    const envs = await findPioEnvironments(workspaceFolder);
    for (const env of envs) {
      const isCurrent = currentElfPath === env.elfPath;
      if (isCurrent) { currentMatchedByPio = true; }
      items.push({
        label: `$(folder) ${env.name}`,
        description: env.elfPath,
        detail: env.targetArch
          ? `Arch: ${env.targetArch}${env.toolPath ? ' | Tool: ' + path.basename(env.toolPath) : ''}${isCurrent ? ' ✓ active' : ''}`
          : isCurrent ? '✓ active' : undefined,
        elfPath: env.elfPath,
        toolPath: env.toolPath,
        targetArch: env.targetArch,
        romElfPath: env.romElfPath,
        source: 'pio',
      });
    }

    const idfBuilds = await findEspIdfBuilds(workspaceFolder);
    for (const build of idfBuilds) {
      const isCurrent = currentElfPath === build.elfPath;
      if (isCurrent) { currentMatchedByEspIdf = true; }
      items.push({
        label: `$(tools) ${build.name}`,
        description: build.elfPath,
        detail: build.targetArch
          ? `Arch: ${build.targetArch}${build.toolPath ? ' | Tool: ' + path.basename(build.toolPath) : ''}${isCurrent ? ' ✓ active' : ''}`
          : isCurrent ? '✓ active' : undefined,
        elfPath: build.elfPath,
        toolPath: build.toolPath,
        targetArch: build.targetArch,
        source: 'esp-idf',
      });
    }
  }

  // If the current ELF was manually browsed (not from a PIO env), show it at the top
  if (currentElfPath && !currentMatchedByPio && !currentMatchedByEspIdf) {
    const name = path.basename(currentElfPath);
    items.unshift({
      label: `$(check) ${name}  (current)`,
      description: currentElfPath,
      detail: 'Currently active — manually selected',
      elfPath: currentElfPath,
      source: 'file',
    });
  }

  // Manual selection option
  items.push({
    label: '$(file) Browse for ELF file...',
    description: 'Select ELF file manually',
    action: 'browse',
  });

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select PlatformIO / ESP-IDF build or ELF file',
    title: 'ESP Decoder: Select ELF File',
  });

  if (!picked) {
    return undefined;
  }

  if (picked.action === 'browse') {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'ELF Files': ['elf'], 'All Files': ['*'] },
      title: 'Select ELF File',
    });
    if (uris && uris.length > 0) {
      return { elfPath: uris[0].fsPath, source: 'file' };
    }
    return undefined;
  }

  return {
    elfPath: picked.elfPath!,
    toolPath: picked.toolPath,
    targetArch: picked.targetArch,
    romElfPath: picked.romElfPath,
    source: picked.source ?? 'file',
  };
}
