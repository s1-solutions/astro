import type { AstroIntegration } from '../../types/public/integrations.js';
import type { RouteInfo, SerializedSSRManifest } from '../../core/app/types.js';
import type { MiddlewareHandler, MiddlewareNext } from '../../types/public/common.js';
import type { APIContext } from '../../types/public/context.js';

export interface PreloadHeadersOptions {
	/**
	 * Whether to add Link headers for modulepreload resources.
	 * @default true
	 */
	modules?: boolean;

	/**
	 * Whether to add Link headers for CSS preload resources.
	 * @default true
	 */
	styles?: boolean;

	/**
	 * Whether to add Link headers for font preload resources.
	 * @default true
	 */
	fonts?: boolean;

	/**
	 * Custom header name prefix for debugging.
	 * If set, adds X-Astro-Preload-{prefix}: count header.
	 * @default undefined
	 */
	debugHeader?: string;
}

export interface PreloadManifest {
	routes: Record<string, PreloadRouteInfo>;
}

export interface PreloadRouteInfo {
	modules: string[];
	styles: string[];
	fonts: string[];
}

/**
 * Creates Link header values for preloading resources.
 * Format: <url>; rel=modulepreload or <url>; rel=preload; as=style
 */
function createLinkHeader(
	type: 'modulepreload' | 'style' | 'font',
	href: string,
): string {
	switch (type) {
		case 'modulepreload':
			return `<${href}>; rel=modulepreload`;
		case 'style':
			return `<${href}>; rel=preload; as=style`;
		case 'font':
			return `<${href}>; rel=preload; as=font; crossorigin`;
	}
}

/**
 * Extract preload information from route info.
 * Links in RouteInfo are simple string URLs. We infer types by extension.
 */
function extractPreloadInfo(routeInfo: RouteInfo): PreloadRouteInfo {
	const modules: string[] = [];
	const styles: string[] = [];
	const fonts: string[] = [];

	// Links are URL strings - infer type by extension
	for (const link of routeInfo.links) {
		if (link.endsWith('.js') || link.endsWith('.mjs')) {
			modules.push(link);
		} else if (link.endsWith('.css')) {
			styles.push(link);
		} else if (
			link.endsWith('.woff') ||
			link.endsWith('.woff2') ||
			link.endsWith('.ttf') ||
			link.endsWith('.otf')
		) {
			fonts.push(link);
		}
	}

	// Also include external stylesheets from styles array
	for (const style of routeInfo.styles) {
		if (style.type === 'external' && !styles.includes(style.src)) {
			styles.push(style.src);
		}
	}

	return { modules, styles, fonts };
}

/**
 * Creates middleware that adds Link preload headers to responses.
 * This middleware reads the manifest to determine which resources to preload.
 */
export function createPreloadMiddleware(
	manifest: SerializedSSRManifest | null,
	options: PreloadHeadersOptions = {},
): MiddlewareHandler {
	const {
		modules: enableModules = true,
		styles: enableStyles = true,
		fonts: enableFonts = true,
		debugHeader,
	} = options;

	// Build route pattern to preload info map
	const routePreloads = new Map<string, PreloadRouteInfo>();

	if (manifest) {
		for (const route of manifest.routes) {
			const preloadInfo = extractPreloadInfo(route as unknown as RouteInfo);
			// Use the route pattern as key
			routePreloads.set(route.routeData.route, preloadInfo);
		}
	}

	return async (context: APIContext, next: MiddlewareNext) => {
		const response = await next();

		// Only add headers for HTML responses
		const contentType = response.headers.get('content-type');
		if (!contentType?.includes('text/html')) {
			return response;
		}

		// Find matching route preload info
		const routePattern = context.routePattern;
		const preloadInfo = routePreloads.get(routePattern);

		if (!preloadInfo) {
			return response;
		}

		const linkHeaders: string[] = [];

		if (enableModules) {
			for (const href of preloadInfo.modules) {
				linkHeaders.push(createLinkHeader('modulepreload', href));
			}
		}

		if (enableStyles) {
			for (const href of preloadInfo.styles) {
				linkHeaders.push(createLinkHeader('style', href));
			}
		}

		if (enableFonts) {
			for (const href of preloadInfo.fonts) {
				linkHeaders.push(createLinkHeader('font', href));
			}
		}

		if (linkHeaders.length === 0) {
			return response;
		}

		// Clone the response to add headers
		const newResponse = new Response(response.body, response);

		// Add Link headers (append to any existing)
		const existingLink = newResponse.headers.get('Link');
		const newLink = existingLink
			? `${existingLink}, ${linkHeaders.join(', ')}`
			: linkHeaders.join(', ');
		newResponse.headers.set('Link', newLink);

		// Add debug header if requested
		if (debugHeader) {
			newResponse.headers.set(`X-Astro-Preload-${debugHeader}`, String(linkHeaders.length));
		}

		return newResponse;
	};
}

/**
 * Astro integration that adds Link preload headers for page resources.
 *
 * This integration:
 * 1. Extracts preload information from the SSR manifest during build
 * 2. Generates a preload manifest JSON file
 * 3. Provides middleware that adds Link headers at runtime
 *
 * @example
 * ```js
 * // astro.config.mjs
 * import { preloadHeaders } from 'astro/integrations';
 *
 * export default {
 *   integrations: [
 *     preloadHeaders({
 *       modules: true,
 *       styles: true,
 *       fonts: true,
 *     }),
 *   ],
 * };
 * ```
 */
export function preloadHeaders(_options: PreloadHeadersOptions = {}): AstroIntegration {
	let preloadManifest: PreloadManifest | null = null;

	return {
		name: 'astro:preload-headers',
		hooks: {
			'astro:build:ssr': ({ manifest, logger }) => {
				// Extract preload info from manifest routes
				preloadManifest = { routes: {} };

				for (const route of manifest.routes) {
					const preloadInfo = extractPreloadInfo(route as unknown as RouteInfo);
					const routePattern = route.routeData.route;

					// Only include routes that have preloadable resources
					if (
						preloadInfo.modules.length > 0 ||
						preloadInfo.styles.length > 0 ||
						preloadInfo.fonts.length > 0
					) {
						preloadManifest.routes[routePattern] = preloadInfo;
					}
				}

				const routeCount = Object.keys(preloadManifest.routes).length;
				logger.info(`Extracted preload info for ${routeCount} routes`);
			},

			'astro:build:done': async ({ dir, logger }) => {
				if (!preloadManifest) {
					return;
				}

				// Write preload manifest to build output
				const fs = await import('node:fs/promises');
				const path = await import('node:path');
				const { fileURLToPath } = await import('node:url');

				const manifestPath = path.join(
					fileURLToPath(dir),
					'_preload-manifest.json',
				);

				await fs.writeFile(manifestPath, JSON.stringify(preloadManifest, null, 2));
				logger.info(`Wrote preload manifest to ${manifestPath}`);
			},

			'astro:config:setup': ({ logger }) => {
				// Note: The middleware will need to be configured differently
				// depending on whether this is dev or prod mode.
				// In production, the manifest is loaded from the build output.
				// For now, we log that middleware should be configured manually.
				logger.info(
					'Preload headers integration active. Use createPreloadMiddleware() in your middleware for runtime Link header injection.',
				);
			},
		},
	};
}

/**
 * Load preload manifest from build output.
 * Use this in your middleware to get the manifest for createPreloadMiddleware().
 */
export async function loadPreloadManifest(buildDir: URL | string): Promise<PreloadManifest | null> {
	try {
		const fs = await import('node:fs/promises');
		const path = await import('node:path');
		const { fileURLToPath } = await import('node:url');

		const dir = typeof buildDir === 'string' ? buildDir : fileURLToPath(buildDir);
		const manifestPath = path.join(dir, '_preload-manifest.json');

		const content = await fs.readFile(manifestPath, 'utf-8');
		return JSON.parse(content) as PreloadManifest;
	} catch {
		return null;
	}
}

export default preloadHeaders;
