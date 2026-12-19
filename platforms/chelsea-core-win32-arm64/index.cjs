"use strict";

/**
 * chelsea-core-win32-arm64 0.1.1 - Windows arm64 native prebuild for chelsea-core.
 *
 * This package only carries the reviewed native binaries. The
 * JavaScript loader in chelsea-core resolves the addon through
 * prebuilds/win32-arm64/chelsea_node.node in this package. Requiring this
 * entry point returns the addon path without loading the binary.
 */
const path = require("node:path");

module.exports = {
	platformTag: "win32-arm64",
	addonPath: path.join(__dirname, "prebuilds", "win32-arm64", "chelsea_node.node"),
};
