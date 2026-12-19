"use strict";

/**
 * chelsea-core-darwin-arm64 0.1.1 - macOS arm64 native prebuild for chelsea-core.
 *
 * This package only carries the reviewed native binaries. The
 * JavaScript loader in chelsea-core resolves the addon through
 * prebuilds/darwin-arm64/chelsea_node.node in this package. Requiring this
 * entry point returns the addon path without loading the binary.
 */
const path = require("node:path");

module.exports = {
	platformTag: "darwin-arm64",
	addonPath: path.join(__dirname, "prebuilds", "darwin-arm64", "chelsea_node.node"),
};
