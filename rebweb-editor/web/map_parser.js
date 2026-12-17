/*
 * Shared parser entry point. In a browser load the repository's static
 * gateway/web/play/map_parser.js before this file. No gateway process is needed.
 */
(function (root) {
	'use strict';

	if (typeof module !== 'undefined' && module.exports)
		module.exports = require('../../gateway/web/play/map_parser.js');
	else
		root.RebwebMapParser = root.DxxMapParser;
}(typeof window !== 'undefined' ? window : globalThis));
