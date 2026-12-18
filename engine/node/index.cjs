'use strict';

/**
 * Compatibility shim: the standalone npm package (`chelsea-core`, in
 * `../../lib/index.cjs`) supersedes this file. The legacy smoke scripts
 * in this directory call `Chelsea.create(addonPath, models, target)`;
 * that signature is preserved here by delegating to the package API.
 * New code should `require('chelsea-core')` (or the repo package root).
 */

const pkg = require('../../lib/index.cjs');

/**
 * Compatibility subclass accepting the legacy create signature.
 *
 * @example
 * ```js
 * const v = await Chelsea.create('/path/to/chelsea_node.node', models, target);
 * ```
 */
class Chelsea extends pkg.Chelsea {
	/**
	 * Legacy signature: create(addonPath, models, target). When the first
	 * argument does not end in `.node`, delegates to the package signature
	 * `create(models, target, options)`.
	 *
	 * @param {string} addonOrModels Addon path (legacy) or models path.
	 * @param {string | Float32Array} modelsOrTarget Models path (legacy) or target.
	 * @param {Float32Array | { addon?: string }} [target] Target (legacy) or options.
	 * @returns {Promise<pkg.Chelsea>} Ready asynchronous handle.
	 */
	static async create(addonOrModels, modelsOrTarget, target) {
    if (typeof addonOrModels === 'string' && addonOrModels.endsWith('.node')) {
      return super.create(modelsOrTarget, target, { addon: addonOrModels });
    }
    // Package signature: create(models, target, options).
    return super.create(addonOrModels, modelsOrTarget, target);
  }
}

module.exports = { Chelsea, ChelseaSync: pkg.ChelseaSync, ChelseaError: pkg.ChelseaError };
