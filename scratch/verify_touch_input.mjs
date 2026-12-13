#!/usr/bin/env node
import { main } from './verify_wasm_headless.mjs';

main(true).catch(error => {
	console.error(error);
	process.exit(1);
});
