import type { Rollup, Plugin as VitePlugin } from 'vite';
import type { BuildInternals } from '../internal.js';
import type { AstroBuildPlugin } from '../plugin.js';
import type { StaticBuildOptions, StylesheetAsset } from '../types.js';

/**
 * Plugin that merges all CSS files for each page into a single CSS file.
 * This restores v3-style CSS bundling where each page has exactly one CSS file.
 *
 * Flow:
 * 1. Wait for all other CSS processing to complete (enforce: 'post')
 * 2. For each page, collect all CSS file references from pageData.styles
 * 3. Concatenate external CSS files into a single per-page CSS file
 * 4. Update pageData.preload.styles with the merged CSS path
 * 5. Remove the individual CSS files from the bundle (keep inline CSS separate)
 */

interface MergedCssInfo {
	pageKey: string;
	mergedFileName: string;
	originalFiles: string[];
	content: string;
}

function vitePluginPageCss(
	_opts: StaticBuildOptions,
	internals: BuildInternals,
): VitePlugin {
	const pageKeyToMergedCss = new Map<string, MergedCssInfo>();

	return {
		name: '@astro/plugin-page-css',
		enforce: 'post',

		async generateBundle(_options: unknown, bundle: Rollup.OutputBundle) {
			// Group CSS files by page
			const pageCssFiles = new Map<string, Array<{ fileName: string; content: string; order: number; depth: number }>>();

			// Collect all CSS asset contents from the bundle
			const cssAssets = new Map<string, string>();
			for (const [fileName, output] of Object.entries(bundle)) {
				if (output.type === 'asset' && fileName.endsWith('.css')) {
					const asset = output as Rollup.OutputAsset;
					if (typeof asset.source === 'string') {
						cssAssets.set(fileName, asset.source);
					}
				}
			}

			// For each page, collect its external CSS files
			for (const [pageKey, pageData] of internals.pagesByKeys) {
				const externalStyles: Array<{ fileName: string; content: string; order: number; depth: number }> = [];

				for (const style of pageData.styles) {
					if (style.sheet.type === 'external') {
						const content = cssAssets.get(style.sheet.src);
						if (content !== undefined) {
							externalStyles.push({
								fileName: style.sheet.src,
								content,
								order: style.order,
								depth: style.depth,
							});
						}
					}
					// Inline styles are kept separate - they're typically small and page-specific
				}

				if (externalStyles.length > 0) {
					pageCssFiles.set(pageKey, externalStyles);
				}
			}

			// Skip if no pages have external CSS to merge
			if (pageCssFiles.size === 0) {
				return;
			}

			// Track which CSS files are used by which pages (for potential cleanup)
			const cssFileUsage = new Map<string, Set<string>>();
			for (const [pageKey, styles] of pageCssFiles) {
				for (const style of styles) {
					if (!cssFileUsage.has(style.fileName)) {
						cssFileUsage.set(style.fileName, new Set());
					}
					cssFileUsage.get(style.fileName)!.add(pageKey);
				}
			}

			// Create merged CSS for each page
			for (const [pageKey, styles] of pageCssFiles) {
				// Sort by depth (deeper = more specific, comes later) then by order
				const sortedStyles = [...styles].sort((a, b) => {
					if (a.depth !== b.depth) return a.depth - b.depth;
					return a.order - b.order;
				});

				// If page only has one CSS file, no need to merge
				if (sortedStyles.length === 1) {
					const pageData = internals.pagesByKeys.get(pageKey);
					if (pageData) {
						pageData.preload.styles.add(sortedStyles[0].fileName);
					}
					continue;
				}

				// Concatenate CSS content
				const mergedContent = sortedStyles
					.map((s) => `/* Source: ${s.fileName} */\n${s.content}`)
					.join('\n\n');

				// Generate merged CSS filename based on page key
				// Use a sanitized version of the page key for the filename
				const sanitizedKey = pageKey
					.replace(/[^a-zA-Z0-9]/g, '-')
					.replace(/-+/g, '-')
					.replace(/^-|-$/g, '')
					|| 'index';
				const mergedFileName = `_astro/${sanitizedKey}.merged.css`;

				// Add merged CSS to bundle
				this.emitFile({
					type: 'asset',
					fileName: mergedFileName,
					source: mergedContent,
				});

				// Store info for tracking
				pageKeyToMergedCss.set(pageKey, {
					pageKey,
					mergedFileName,
					originalFiles: sortedStyles.map((s) => s.fileName),
					content: mergedContent,
				});

				// Update pageData.preload.styles with merged CSS
				const pageData = internals.pagesByKeys.get(pageKey);
				if (pageData) {
					pageData.preload.styles.add(mergedFileName);

					// Update pageData.styles to use the merged CSS
					// Keep inline styles, replace external with merged
					const inlineStyles = pageData.styles.filter((s) => s.sheet.type === 'inline');
					const mergedSheet: StylesheetAsset = { type: 'external', src: mergedFileName };

					// Replace styles array with inline styles + single merged external
					pageData.styles = [
						...inlineStyles,
						{ depth: 0, order: 0, sheet: mergedSheet },
					];
				}
			}

			// Optionally remove CSS files that are now fully merged and not used elsewhere
			// We keep CSS files that might be used by non-page routes or other purposes
			for (const [fileName, usage] of cssFileUsage) {
				// Only remove if ALL pages using this CSS have been merged
				const allPagesMerged = [...usage].every((pageKey) => pageKeyToMergedCss.has(pageKey));
				if (allPagesMerged && usage.size > 0) {
					// Check if this file is referenced by any page's preload.styles (shouldn't be after merging)
					let stillNeeded = false;
					for (const pageData of internals.pagesByKeys.values()) {
						if (pageData.preload.styles.has(fileName)) {
							stillNeeded = true;
							break;
						}
					}

					if (!stillNeeded) {
						delete bundle[fileName];
					}
				}
			}
		},
	};
}

export function pluginPageCss(
	opts: StaticBuildOptions,
	internals: BuildInternals,
): AstroBuildPlugin {
	return {
		targets: ['client'],
		hooks: {
			'build:before': () => {
				return {
					vitePlugin: vitePluginPageCss(opts, internals),
				};
			},
		},
	};
}
