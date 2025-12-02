import type { Rollup, Plugin as VitePlugin } from 'vite';
import type { BuildInternals } from '../internal.js';
import { getScriptsForPage } from '../internal.js';
import type { AstroBuildPlugin } from '../plugin.js';
import type { StaticBuildOptions } from '../types.js';

/**
 * Virtual module prefix for per-page script bundles.
 * Format: astro:page-scripts/[encoded-page-key]
 *
 * Page keys contain characters like '&' and '/' that need encoding
 * to work as valid module IDs.
 */
export const PAGE_SCRIPTS_PREFIX = 'astro:page-scripts/';
export const RESOLVED_PAGE_SCRIPTS_PREFIX = '\0' + PAGE_SCRIPTS_PREFIX;

/**
 * Encode a page key for use in a virtual module ID.
 * Uses base64url encoding to avoid special characters.
 */
function encodePageKey(pageKey: string): string {
	return Buffer.from(pageKey).toString('base64url');
}

/**
 * Decode a page key from a virtual module ID.
 */
function decodePageKey(encoded: string): string {
	return Buffer.from(encoded, 'base64url').toString('utf8');
}

/**
 * Generates the set of page bundle entry points for the client build.
 * Each page with scripts gets a virtual module that imports all its scripts.
 */
export function getPageScriptBundleEntries(internals: BuildInternals): Set<string> {
	const entries = new Set<string>();
	for (const [pageKey, scripts] of internals.scriptsByPageKey) {
		if (scripts.size > 0) {
			entries.add(`${PAGE_SCRIPTS_PREFIX}${encodePageKey(pageKey)}`);
		}
	}
	return entries;
}

/**
 * Vite plugin that creates virtual modules for per-page script bundles.
 * Each virtual module imports all scripts associated with that page,
 * allowing Vite/Rollup to bundle them into a single output file.
 */
function vitePluginPageScripts(
	_opts: StaticBuildOptions,
	internals: BuildInternals,
): VitePlugin {
	// Map from output chunk fileName to page key for tracking
	const chunkToPageKey = new Map<string, string>();
	// Map from page key to resolved virtual module ID
	const pageKeyToResolvedId = new Map<string, string>();

	return {
		name: '@astro/plugin-page-scripts',

		resolveId(id: string) {
			if (id.startsWith(PAGE_SCRIPTS_PREFIX)) {
				const encodedPageKey = id.slice(PAGE_SCRIPTS_PREFIX.length);
				const resolvedId = RESOLVED_PAGE_SCRIPTS_PREFIX + encodedPageKey;
				// Store mapping from encoded key to actual page key
				const pageKey = decodePageKey(encodedPageKey);
				pageKeyToResolvedId.set(pageKey, resolvedId);
				return resolvedId;
			}
			return undefined;
		},

		load(id: string) {
			if (id.startsWith(RESOLVED_PAGE_SCRIPTS_PREFIX)) {
				const encodedPageKey = id.slice(RESOLVED_PAGE_SCRIPTS_PREFIX.length);
				const pageKey = decodePageKey(encodedPageKey);
				const scripts = getScriptsForPage(internals, pageKey);

				if (scripts.size === 0) {
					return { code: '// No scripts for this page' };
				}

				// Generate imports for all scripts associated with this page
				const imports = Array.from(scripts)
					.map((scriptId) => `import '${scriptId}';`)
					.join('\n');

				return {
					code: `// Page scripts bundle for: ${pageKey}\n${imports}\n`,
				};
			}
			return null;
		},

		generateBundle(_options: unknown, bundle: Rollup.OutputBundle) {
			// Track which output chunks correspond to which page bundles
			for (const [fileName, chunk] of Object.entries(bundle)) {
				if (chunk.type !== 'chunk') continue;
				const outputChunk = chunk as Rollup.OutputChunk;
				if (!outputChunk.facadeModuleId?.startsWith(RESOLVED_PAGE_SCRIPTS_PREFIX)) continue;

				const encodedPageKey = outputChunk.facadeModuleId.slice(RESOLVED_PAGE_SCRIPTS_PREFIX.length);
				const pageKey = decodePageKey(encodedPageKey);
				chunkToPageKey.set(fileName, pageKey);

				// Store the bundled script path in the page's preload data
				const pageData = internals.pagesByKeys.get(pageKey);
				if (pageData) {
					// Add to preload.modules for Link header generation
					pageData.preload.modules.add(fileName);
				}
			}
		},
	};
}

/**
 * Build plugin that handles per-page script bundling.
 * Runs during the client build phase to create bundled script files.
 */
export function pluginPageScripts(
	opts: StaticBuildOptions,
	internals: BuildInternals,
): AstroBuildPlugin {
	return {
		targets: ['client'],
		hooks: {
			'build:before': () => {
				return {
					vitePlugin: vitePluginPageScripts(opts, internals),
				};
			},
		},
	};
}
