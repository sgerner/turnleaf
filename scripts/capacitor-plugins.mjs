import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
export const projectRoot = dirname(scriptDirectory);

let cachedJsdomConstructor = null;

function getJsdomConstructor() {
  if (!cachedJsdomConstructor) {
    const req = createRequire(import.meta.url);
    try {
      cachedJsdomConstructor = req('jsdom').JSDOM;
    } catch (error) {
      if (error && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND')) {
        throw new Error(
          'jsdom is required for XML/plist parsing; run "npm ci" before invoking XML manifest checks.',
          { cause: error },
        );
      }
      throw error;
    }
  }
  return cachedJsdomConstructor;
}

const INCOMPATIBLE_CORDOVA_PLUGINS = new Set([
  'cordova-plugin-statusbar',
  'cordova-plugin-splashscreen',
  'cordova-plugin-ionic-webview',
  'cordova-plugin-crosswalk-webview',
  'cordova-plugin-wkwebview-engine',
  'cordova-plugin-console',
  'cordova-plugin-music-controls',
  'cordova-plugin-add-swift-support',
  'cordova-plugin-ionic-keyboard',
  'cordova-plugin-braintree',
]);

export function toPosixPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

export function normalizeRepoPath(rawPath) {
  return toPosixPath(String(rawPath ?? '').trim()).replace(/^(?:\.\/|\/)+/, '');
}

export function extractNodeModulesPackageChain(lockfileKey) {
  const normalized = normalizeRepoPath(lockfileKey);
  if (!normalized) {
    return [];
  }
  const firstMarker = normalized.startsWith('node_modules/')
    ? 0
    : normalized.indexOf('/node_modules/');
  if (firstMarker === -1) {
    return [];
  }
  const tail =
    firstMarker === 0
      ? normalized.slice('node_modules/'.length)
      : normalized.slice(firstMarker + '/node_modules/'.length);
  return tail
    .split('/node_modules/')
    .map((segment) => segment.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export function extractNodeModulesPackageName(lockfileKey) {
  const chain = extractNodeModulesPackageChain(lockfileKey);
  return chain.length > 0 ? chain[chain.length - 1] : '';
}

export function extractOverridePackageName(rawSpec) {
  const trimmed = String(rawSpec ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '@') {
    return '';
  }
  if (trimmed.startsWith('@')) {
    const versionAtIndex = trimmed.indexOf('@', 1);
    return (versionAtIndex === -1 ? trimmed : trimmed.slice(0, versionAtIndex)).trim();
  }
  const versionAtIndex = trimmed.indexOf('@');
  return (versionAtIndex === -1 ? trimmed : trimmed.slice(0, versionAtIndex)).trim();
}

export function extractPackageSwiftNodeModuleKeys(packageSwiftContent) {
  const keys = new Set();
  const normalizedSource = String(packageSwiftContent ?? '').replace(/\r\n?/g, '\n');
  const pattern = /\bpath:\s*"([^"]+)"/g;
  for (const match of normalizedSource.matchAll(pattern)) {
    const normalized = posix.normalize(toPosixPath(match[1])).replace(/\/+$/, '');
    const nodeModulesIndex = normalized.startsWith('node_modules/')
      ? 0
      : normalized.indexOf('/node_modules/');
    if (nodeModulesIndex !== -1) {
      const key = nodeModulesIndex === 0 ? normalized : normalized.slice(nodeModulesIndex + 1);
      if (key.length > 'node_modules/'.length) {
        keys.add(key);
      }
    }
  }
  return keys;
}

export function resolveLockPackagePath(packages, fromDir, dependencyName) {
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) {
    return null;
  }
  const dep = String(dependencyName ?? '').trim();
  if (!dep) {
    return null;
  }
  let current = normalizeRepoPath(fromDir).replace(/\/+$/, '');
  while (true) {
    const candidate = current ? `${current}/node_modules/${dep}` : `node_modules/${dep}`;
    if (Object.hasOwn(packages, candidate)) {
      return candidate;
    }
    if (!current) {
      return null;
    }
    const nestedIndex = current.lastIndexOf('/node_modules/');
    current = nestedIndex === -1 ? '' : current.slice(0, nestedIndex);
  }
}

/**
 * Strips `//` line comments and `/* ... *\/` block comments while preserving
 * single-quoted, double-quoted, and template-literal string contents (such as URLs).
 */
export function stripCodeComments(source) {
  let result = '';
  let index = 0;
  let quote = null;

  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];

    if (quote !== null) {
      result += ch;
      if (ch === '\\' && index + 1 < source.length) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      index += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      result += ch;
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') {
          result += '\n';
        }
        index += 1;
      }
      index += 2;
      continue;
    }

    result += ch;
    index += 1;
  }

  return result;
}

export function toCapacitorSwiftPackageName(packageName) {
  const normalized = packageName
    .replace(/\//g, '_')
    .replace(/-/g, '_')
    .replace(/@/g, '')
    .replace(/_\w/g, (match) => match[1].toUpperCase());
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function toGradleProjectName(packageName) {
  return `:${packageName.replace('@', '').replace(/\//g, '-')}`;
}

function parseStringArrayLiteral(arrayBody) {
  const items = [];
  const itemPattern = /(['"`])([^'"`]+)\1/g;
  for (const match of arrayBody.matchAll(itemPattern)) {
    items.push(match[2]);
  }
  return items;
}

export function parseCapacitorConfig(content, configPath = 'capacitor.config.ts') {
  const stripped = stripCodeComments(content);
  const appIdMatch = /\bappId\s*:\s*(['"`])([^'"`]*)\1/.exec(stripped);
  const appId = appIdMatch?.[2]?.trim() ?? '';

  if (!appId) {
    throw new Error(`${configPath} must define a non-empty string literal appId.`);
  }

  const topIncludeMatch = /\bincludePlugins\s*:\s*\[([\s\S]*?)\]/.exec(stripped);
  const includePlugins = topIncludeMatch ? parseStringArrayLiteral(topIncludeMatch[1]) : null;

  return {
    appId,
    includePlugins,
  };
}

export function parseSupportedLocalesFromSource(
  sourceContent,
  label = 'src/lib/i18n/index.svelte.ts',
) {
  const stripped = stripCodeComments(String(sourceContent ?? ''));
  const arrayMatch = /\bexport\s+const\s+SUPPORTED_LOCALES\b[^=]*=\s*\[([^\]]*)\]\s*;/.exec(
    stripped,
  );
  if (!arrayMatch) {
    return {
      ok: false,
      error: `${label} must export a SUPPORTED_LOCALES array literal.`,
    };
  }

  const locales = [];
  for (const entryMatch of arrayMatch[1].matchAll(/\{([^{}]*)\}/g)) {
    const codeMatch = /\bcode\s*:\s*(['"`])([^'"`]+)\1/.exec(entryMatch[1]);
    if (!codeMatch?.[2]?.trim()) {
      return {
        ok: false,
        error: `${label} SUPPORTED_LOCALES entries must define string literal code fields.`,
      };
    }
    locales.push(codeMatch[2].trim());
  }

  if (locales.length === 0) {
    return {
      ok: false,
      error: `${label} SUPPORTED_LOCALES must declare at least one locale.`,
    };
  }

  return {
    ok: true,
    locales,
  };
}

export function readCapacitorConfig(rootDir = projectRoot) {
  const tsPath = join(rootDir, 'capacitor.config.ts');
  if (existsSync(tsPath)) {
    return {
      configPath: 'capacitor.config.ts',
      ...parseCapacitorConfig(readFileSync(tsPath, 'utf8'), 'capacitor.config.ts'),
    };
  }

  const jsonPath = join(rootDir, 'capacitor.config.json');
  if (existsSync(jsonPath)) {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const appId = typeof parsed.appId === 'string' ? parsed.appId.trim() : '';
    if (!appId) {
      throw new Error('capacitor.config.json must define a non-empty string appId.');
    }
    return {
      configPath: 'capacitor.config.json',
      appId,
      includePlugins: Array.isArray(parsed.includePlugins) ? parsed.includePlugins : null,
    };
  }

  throw new Error('Missing capacitor.config.ts (or capacitor.config.json).');
}

function parsePlistElement(element, label) {
  const tag = element.tagName;

  switch (tag) {
    case 'dict': {
      const children = Array.from(element.children);
      if (children.length % 2 !== 0) {
        throw new Error(`${label} has an unpaired <key> or value inside <dict>.`);
      }

      const entries = {};
      const types = {};
      for (let index = 0; index < children.length; index += 2) {
        const keyNode = children[index];
        const valueNode = children[index + 1];
        if (keyNode.tagName !== 'key') {
          throw new Error(`${label} expected <key> in <dict>, found <${keyNode.tagName}> instead.`);
        }
        if (valueNode.tagName === 'key') {
          throw new Error(
            `${label} key "${keyNode.textContent ?? ''}" is followed by another <key> instead of a plist value.`,
          );
        }
        if (keyNode.children.length > 0) {
          throw new Error(`${label} <key> must contain plain text only.`);
        }
        const keyName = (keyNode.textContent ?? '').trim();
        if (!keyName) {
          throw new Error(`${label} contains an empty <key> inside <dict>.`);
        }
        if (Object.hasOwn(entries, keyName)) {
          throw new Error(`${label} contains duplicate plist key "${keyName}".`);
        }
        const parsedValue = parsePlistElement(valueNode, label);
        entries[keyName] = parsedValue.value;
        types[keyName] = parsedValue.type;
      }

      return { type: 'dict', value: entries, fieldTypes: types };
    }

    case 'array': {
      const items = Array.from(element.children).map(
        (child) => parsePlistElement(child, label).value,
      );
      return { type: 'array', value: items };
    }

    case 'string':
    case 'date':
    case 'data': {
      if (element.children.length > 0) {
        throw new Error(`${label} <${tag}> must not contain nested XML elements.`);
      }
      return { type: tag, value: element.textContent ?? '' };
    }

    case 'integer': {
      if (element.children.length > 0) {
        throw new Error(`${label} <integer> must not contain nested XML elements.`);
      }
      const raw = (element.textContent ?? '').trim();
      if (!/^[+-]?\d+$/.test(raw)) {
        throw new Error(`${label} has invalid <integer> value "${raw}".`);
      }
      return { type: 'integer', value: Number.parseInt(raw, 10) };
    }

    case 'real': {
      if (element.children.length > 0) {
        throw new Error(`${label} <real> must not contain nested XML elements.`);
      }
      const raw = (element.textContent ?? '').trim();
      const parsed = Number(raw);
      if (!raw || Number.isNaN(parsed)) {
        throw new Error(`${label} has invalid <real> value "${raw}".`);
      }
      return { type: 'real', value: parsed };
    }

    case 'true':
    case 'false': {
      if (element.children.length > 0 || (element.textContent ?? '').trim() !== '') {
        throw new Error(`${label} <${tag}/> must be an empty boolean element.`);
      }
      return { type: 'boolean', value: tag === 'true' };
    }

    default:
      throw new Error(`${label} contains unsupported plist XML element <${tag}>.`);
  }
}

function serializeXmlElement(element) {
  const attributes = {};
  for (const attr of Array.from(element.attributes)) {
    attributes[attr.name] = attr.value;
  }
  const children = Array.from(element.children).map((child) => serializeXmlElement(child));
  return {
    tagName: element.tagName,
    attributes,
    children,
    textContent: element.textContent ?? '',
  };
}

/**
 * Parses an arbitrary XML document using JSDOM's strict W3C XML parser loaded lazily
 * via `getJsdomConstructor()` so callers without `node_modules` can still import this module.
 */
export function parseXmlDocument(xmlContent, label = 'xml') {
  if (typeof xmlContent !== 'string' || xmlContent.trim() === '') {
    return {
      ok: false,
      error: `${label} is empty or not valid XML.`,
    };
  }
  if (/<!ENTITY\b/i.test(xmlContent)) {
    return {
      ok: false,
      error: `${label} must not declare XML entities.`,
    };
  }

  const JSDOM = getJsdomConstructor();
  let dom;
  try {
    dom = new JSDOM(xmlContent, { contentType: 'application/xml' });
    const { document } = dom.window;
    const root = document.documentElement;

    if (
      !root ||
      root.tagName === 'parsererror' ||
      document.getElementsByTagName('parsererror').length > 0
    ) {
      return {
        ok: false,
        error: `${label} contains malformed XML.`,
      };
    }

    return {
      ok: true,
      root: serializeXmlElement(root),
    };
  } catch (error) {
    return {
      ok: false,
      error: `${label} contains malformed XML: ${error.message}`,
    };
  } finally {
    dom?.window?.close();
  }
}

/**
 * Parses an Apple XML PropertyList (`.plist` or `.xcprivacy`) using JSDOM's strict W3C XML parser.
 */
export function parseXmlPlist(xmlContent, label = 'plist') {
  if (typeof xmlContent !== 'string' || xmlContent.trim() === '') {
    return {
      ok: false,
      error: `${label} is empty or not valid XML.`,
    };
  }

  const JSDOM = getJsdomConstructor();
  let dom;
  try {
    dom = new JSDOM(xmlContent, { contentType: 'application/xml' });
    const { document } = dom.window;
    const root = document.documentElement;

    if (!root || root.tagName !== 'plist') {
      return {
        ok: false,
        error: `${label} root XML element must be <plist>, found <${root?.tagName ?? 'none'}>.`,
      };
    }

    const rootChildren = Array.from(root.children);
    if (rootChildren.length !== 1 || rootChildren[0].tagName !== 'dict') {
      return {
        ok: false,
        error: `${label} <plist> must contain a single top-level <dict> element.`,
      };
    }

    const parsedRoot = parsePlistElement(rootChildren[0], label);
    return {
      ok: true,
      dict: parsedRoot.value,
      fieldTypes: parsedRoot.fieldTypes,
    };
  } catch (error) {
    return {
      ok: false,
      error: `${label} contains malformed XML: ${error.message}`,
    };
  } finally {
    dom?.window?.close();
  }
}

function resolveDependencyPackageJsonPath(rootDir, depName) {
  const directPath = join(rootDir, 'node_modules', ...depName.split('/'), 'package.json');
  if (existsSync(directPath)) {
    return directPath;
  }

  try {
    const req = createRequire(join(rootDir, 'package.json'));
    return req.resolve(`${depName}/package.json`);
  } catch {
    return null;
  }
}

function inspectCordovaPluginXml(pluginXmlContent, pluginId) {
  if (INCOMPATIBLE_CORDOVA_PLUGINS.has(pluginId)) {
    return { ios: false, android: false };
  }

  const JSDOM = getJsdomConstructor();
  let dom;
  try {
    dom = new JSDOM(pluginXmlContent, { contentType: 'application/xml' });
    const { document } = dom.window;
    const platforms = Array.from(document.getElementsByTagName('platform'));
    const iosPlatform = platforms.find((el) => el.getAttribute('name') === 'ios');
    const androidPlatform = platforms.find((el) => el.getAttribute('name') === 'android');

    let ios = false;
    if (iosPlatform) {
      const hasPackageAttr = Boolean(iosPlatform.getAttribute('package'));
      const hasSources =
        iosPlatform.getElementsByTagName('source-file').length > 0 ||
        iosPlatform.getElementsByTagName('header-file').length > 0;
      ios = hasPackageAttr || hasSources;
    }

    return {
      ios,
      iosCordovaPackageAttr: Boolean(iosPlatform?.getAttribute('package')),
      android: Boolean(androidPlatform),
    };
  } catch {
    return { ios: false, android: false };
  } finally {
    dom?.window?.close();
  }
}

/**
 * Resolves installed Capacitor (and compatible Cordova) plugins for iOS and Android
 * from `package.json` and `node_modules` metadata without invoking native toolchains.
 */
export function resolveInstalledCapacitorPlugins(rootDir = projectRoot) {
  const packageJsonPath = join(rootDir, 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const errors = [];

  let appId = '';
  let includePlugins = null;
  try {
    const capConfig = readCapacitorConfig(rootDir);
    appId = capConfig.appId;
    includePlugins = capConfig.includePlugins;
  } catch (error) {
    errors.push(error.message);
  }

  const candidateNames = includePlugins ?? [
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
  ];

  const seen = new Set();
  const iosPlugins = [];
  const androidPlugins = [];
  const iosSpmDir = join(rootDir, 'ios', 'App', 'CapApp-SPM');
  const androidDir = join(rootDir, 'android');

  for (const depName of candidateNames) {
    if (seen.has(depName)) continue;
    seen.add(depName);

    const depPkgPath = resolveDependencyPackageJsonPath(rootDir, depName);
    if (!depPkgPath) {
      errors.push(
        `Dependency "${depName}" declared in package.json is missing from node_modules. Run \`npm ci\`.`,
      );
      continue;
    }

    const pluginRootPath = dirname(depPkgPath);
    const meta = JSON.parse(readFileSync(depPkgPath, 'utf8'));
    const swiftName = toCapacitorSwiftPackageName(depName);

    if (meta.capacitor && typeof meta.capacitor === 'object') {
      if (meta.capacitor.ios) {
        const pluginPackageSwiftPath = join(pluginRootPath, 'Package.swift');
        if (!existsSync(pluginPackageSwiftPath)) {
          errors.push(
            `Installed iOS Capacitor plugin "${depName}" is missing Package.swift at ${toPosixPath(relative(rootDir, pluginPackageSwiftPath))}.`,
          );
        }
        iosPlugins.push({
          id: depName,
          version: meta.version,
          type: 'capacitor',
          rootPath: pluginRootPath,
          packageName: swiftName,
          productName: swiftName,
          packagePath: toPosixPath(relative(iosSpmDir, pluginRootPath)),
        });
      }

      if (meta.capacitor.android) {
        let androidSrc = meta.capacitor.android.src || 'android';
        if (existsSync(join(pluginRootPath, androidSrc, depName))) {
          androidSrc = posix.join('android', depName);
        }
        const androidModuleAbs = resolve(pluginRootPath, androidSrc);
        androidPlugins.push({
          id: depName,
          version: meta.version,
          type: 'capacitor',
          rootPath: pluginRootPath,
          gradleProject: toGradleProjectName(depName),
          projectDir: toPosixPath(relative(androidDir, androidModuleAbs)),
          projectDirAbs: androidModuleAbs,
        });
      }
      continue;
    }

    const pluginXmlPath = join(pluginRootPath, 'plugin.xml');
    if (existsSync(pluginXmlPath)) {
      const cordovaInfo = inspectCordovaPluginXml(readFileSync(pluginXmlPath, 'utf8'), depName);
      if (cordovaInfo.ios) {
        const pkgName = cordovaInfo.iosCordovaPackageAttr ? depName : swiftName;
        const pkgPath = cordovaInfo.iosCordovaPackageAttr
          ? toPosixPath(relative(iosSpmDir, pluginRootPath))
          : `../../capacitor-cordova-ios-plugins/sources/${swiftName}`;
        iosPlugins.push({
          id: depName,
          version: meta.version,
          type: 'cordova',
          rootPath: pluginRootPath,
          packageName: pkgName,
          productName: pkgName,
          packagePath: pkgPath,
        });
      }
      if (cordovaInfo.android) {
        androidPlugins.push({
          id: depName,
          version: meta.version,
          type: 'cordova',
          rootPath: pluginRootPath,
          gradleProject: null,
          projectDir: null,
          projectDirAbs: pluginRootPath,
        });
      }
    }
  }

  return {
    appId,
    packageVersion: packageJson.version,
    iosPlugins,
    androidPlugins,
    errors,
  };
}
