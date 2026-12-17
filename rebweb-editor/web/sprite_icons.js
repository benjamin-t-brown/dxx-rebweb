'use strict';
// Powerup icons decoded from the player's own retail data (never bundled); see pig_reader.js.
(function (root) {
	const pig = typeof module !== 'undefined' && module.exports ? require('./pig_reader.js') : root.RebwebPig;

	// Fetches the game files from the local server and returns {powerup id: data URL}, or {} without them.
	async function loadPowerupIcons(game, fetchFn = fetch) {
		try {
			const files = await pig.loadGameFiles(game, 'groupa', fetchFn);
			if (!files)
				return {};
			const urls = {};
			for (const [id, {width, height, rgba}] of Object.entries(pig.powerupIcons(game, files))) {
				const canvas = document.createElement('canvas');
				canvas.width = width;
				canvas.height = height;
				canvas.getContext('2d').putImageData(new ImageData(rgba, width, height), 0, 0);
				urls[id] = canvas.toDataURL();
			}
			return urls;
		} catch (error) {
			return {};
		}
	}

	const api = {powerupIcons: pig.powerupIcons, loadPowerupIcons};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.RebwebSprites = api;
}(typeof window !== 'undefined' ? window : globalThis));
