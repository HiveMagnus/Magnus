import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { draftEntryPoint, isDraftScript, SkillDraftError } from './skill-draft.js';

// ─── Skill manifest shape (mirrors skills/<name>/manifest.json) ───

export interface SkillManifest {
  name: string;
  version: string;
  description: string;
  author: string;
  entryPoint: string;
  dependencies: string[];
  tags: string[];
  draft?: boolean;
}

export interface SkillDetail extends SkillManifest {
  /** All file names within the skill directory */
  files: string[];
}

// ─── Helpers ───

import { getSkillsDir as getPackageSkillsDir } from '@hivemagnus/magnus-skills';
import { SKILL_FILE_NAME_PATTERN, SKILL_NAME_PATTERN } from '../schemas/skills.js';

/** Skills directory — uses SKILLS_DIR env var or the magnus-skills package path */
export function getSkillsDir(): string {
  return process.env['SKILLS_DIR'] ?? getPackageSkillsDir();
}

/** One path segment: no separator, no NUL, and neither `.` nor `..`. */
function isPathSegment(value: string): boolean {
  return value.length > 0 && value.length <= 255 && value !== '.' && value !== '..' && !/[/\\\0]/.test(value);
}

/** Refused before any path is built, so a name can never reach outside the skills directory. */
export class InvalidSkillPathError extends Error {
  readonly status = 400;
  readonly code = 'VALIDATION_ERROR';
}

/**
 * The directory of one skill. The name is one plain path segment, so the result is always a
 * direct child of the skills directory. Names from older installs may hold dots or spaces and
 * stay readable; path separators, `.` and `..` are never accepted.
 */
function skillDir(skillName: string): string {
  if (!isPathSegment(skillName)) throw new InvalidSkillPathError('Invalid skill name');
  return path.join(getSkillsDir(), skillName);
}

function manifestPath(skillName: string): string {
  return path.join(skillDir(skillName), 'manifest.json');
}

/** A file directly inside a skill directory. */
function skillFilePath(skillName: string, fileName: string): string {
  if (!isPathSegment(fileName)) throw new InvalidSkillPathError('Invalid skill file name');
  return path.join(skillDir(skillName), fileName);
}

async function readManifest(skillName: string): Promise<SkillManifest> {
  const raw = await fs.readFile(manifestPath(skillName), 'utf-8');
  return JSON.parse(raw) as SkillManifest;
}

async function writeManifest(skillName: string, manifest: SkillManifest): Promise<void> {
  await fs.writeFile(manifestPath(skillName), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
}

async function listFilesInDir(dirPath: string): Promise<string[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => e.name);
}

async function skillDetail(name: string, manifest: SkillManifest): Promise<SkillDetail> {
  const files = await listFilesInDir(skillDir(name));
  const entry = manifest.entryPoint ?? 'run.sh';
  // Only inspect regular files listed in this directory. A missing or unreadable entry
  // point must never make a draft look ready.
  const source = files.includes(entry) ? await getSkillFile(name, entry) : null;
  const draft = manifest.draft === true || source === null || isDraftScript(name, source);
  return { ...manifest, files, draft };
}

/** A named action can differ from the manifest entry point. Some actions only
 * exist on the node. A known local template must never reach the queue. */
export async function checkSkillAction(skill: SkillDetail, fileName: string): Promise<void> {
  if (skill.draft) throw new SkillDraftError();
  if (fileName !== skill.entryPoint && skill.files?.includes(fileName)) {
    const source = await getSkillFile(skill.name, fileName);
    if (source === null || isDraftScript(skill.name, source)) throw new SkillDraftError();
  }
}

/** The two direct skill paths used by Governor and native node installs.
 * Other cron commands do not necessarily refer to a server-side skill. */
export async function checkScheduledSkill(command: string): Promise<void> {
  const match = /^(?:~\/\.magnus|\/opt\/magnus)\/skills\/([^/]+)\/(?:[^/]+\/)?([^/]+)$/.exec(command);
  if (!match) return;
  const skill = await getSkill(match[1]!);
  if (skill) await checkSkillAction(skill, match[2]!);
}

// ─── Public API ───

/** List all skills by scanning the skills directory for manifest.json files. */
export async function listSkills(): Promise<SkillDetail[]> {
  const dir = getSkillsDir();

  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    // Skills dir doesn't exist yet
    return [];
  }

  const skills: SkillDetail[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = await readManifest(entry.name);
      skills.push(await skillDetail(entry.name, manifest));
    } catch {
      // Skip directories without valid manifest
    }
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/** Get a single skill by name. Returns null if not found. */
export async function getSkill(name: string): Promise<SkillDetail | null> {
  try {
    const manifest = await readManifest(name);
    return await skillDetail(name, manifest);
  } catch {
    return null;
  }
}

/** Read a specific file from a skill directory. */
export async function getSkillFile(skillName: string, fileName: string): Promise<string | null> {
  try {
    return await fs.readFile(skillFilePath(skillName, fileName), 'utf-8');
  } catch {
    return null;
  }
}

/** Create a new skill directory with manifest.json and optional entry point. */
export async function createSkill(data: {
  name: string;
  version: string;
  description?: string;
  author?: string;
  entryPoint?: string;
  dependencies?: string[];
  tags?: string[];
  /** Generated proposals are review material, never the runnable entry point. */
  proposal?: { readme: string; script?: string };
}): Promise<SkillDetail> {
  if (!SKILL_NAME_PATTERN.test(data.name)) throw new InvalidSkillPathError('A skill name may contain only letters, digits, underscores and hyphens');
  const dir = skillDir(data.name);
  // Resolved before anything is created, so a refused entry point leaves no half-made skill.
  const entryPoint = data.entryPoint ?? 'run.sh';
  if (!SKILL_FILE_NAME_PATTERN.test(entryPoint)) throw new InvalidSkillPathError('Invalid skill entry point');
  const entryPath = skillFilePath(data.name, entryPoint);

  if (entryPoint === 'manifest.json') throw new InvalidSkillPathError('Reserved skill entry point');

  await fs.mkdir(getSkillsDir(), { recursive: true });
  try {
    await fs.mkdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Skill "${data.name}" already exists`);
    throw err;
  }

  const manifest: SkillManifest = {
    name: data.name,
    version: data.version,
    description: data.description ?? '',
    author: data.author ?? '',
    entryPoint: data.entryPoint ?? 'run.sh',
    dependencies: data.dependencies ?? [],
    tags: data.tags ?? [],
    ...(data.proposal ? { draft: true } : {}),
  };

  // Publish the manifest last so a partially written directory is never listed.
  try {
    await fs.writeFile(entryPath, draftEntryPoint, { flag: 'wx', mode: data.proposal ? 0o644 : 0o755 });
    if (data.proposal) {
      await fs.writeFile(skillFilePath(data.name, 'README.md'), data.proposal.readme, { flag: 'wx' });
      if (data.proposal.script) {
        await fs.writeFile(skillFilePath(data.name, 'proposal.txt'), data.proposal.script, { flag: 'wx', mode: 0o600 });
      }
    }
    await writeManifest(data.name, manifest);
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
  return skillDetail(data.name, manifest);
}

/** Update a skill's manifest fields. */
export async function updateSkill(
  name: string,
  data: Partial<Omit<SkillManifest, 'name'>>,
): Promise<SkillDetail> {
  const manifest = await readManifest(name);

  if (data.version !== undefined) manifest.version = data.version;
  if (data.description !== undefined) manifest.description = data.description;
  if (data.author !== undefined) manifest.author = data.author;
  if (data.entryPoint !== undefined) {
    if (data.entryPoint === 'manifest.json' || !SKILL_FILE_NAME_PATTERN.test(data.entryPoint)) throw new InvalidSkillPathError('Invalid skill entry point');
    manifest.entryPoint = data.entryPoint;
  }
  if (data.dependencies !== undefined) manifest.dependencies = data.dependencies;
  if (data.tags !== undefined) manifest.tags = data.tags;

  await writeManifest(name, manifest);

  return skillDetail(name, manifest);
}

/** Update (or create) a file within a skill directory. */
export async function updateSkillFile(
  skillName: string,
  fileName: string,
  content: string,
): Promise<void> {
  // A raw save is not an approval. Use the metadata route to edit proposals.
  if (fileName === 'manifest.json' && (await readManifest(skillName)).draft) throw new SkillDraftError();
  await fs.writeFile(skillFilePath(skillName, fileName), content, 'utf-8');
}

/** Delete a skill directory entirely. */
export async function deleteSkill(name: string): Promise<void> {
  const dir = skillDir(name);
  await fs.rm(dir, { recursive: true, force: true });
}
