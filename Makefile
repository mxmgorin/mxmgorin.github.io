
.PHONY: web seo github build

web:
	@echo "Starting local server on http://localhost:8000"
	python3 -m http.server 8000

# Generate SEO surfaces: per-post static pages under blog/, sitemap.xml,
# robots.txt, feed.xml, and the index.html <noscript> fallback.
seo:
	node tools/build-seo.mjs

# Refresh data/github.json: star and merged PR counts for the projects page.
github:
	node tools/build-github.mjs

# Build the deployable site in _site/: index.html with inline minified CSS and
# one minified module bundle. Needs `npm install` once.
build:
	node tools/build-site.mjs
