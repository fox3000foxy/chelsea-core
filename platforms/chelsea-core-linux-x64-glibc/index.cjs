"use strict";

/**
 * chelsea-core-linux-x64-glibc 0.1.1 - Linux x64 (glibc) native prebuild for chelsea-core.
 *
 * This package only carries the reviewed native binaries. The
 * JavaScript loader in chelsea-core resolves the addon through
 * prebuilds/linux-x64-glibc/chelsea_node.node in this package. Requiring this
 * entry point returns the addon path without loading the binary.
 */
const path = require("node:path");

module.exports = {
	platformTag: "linux-x64-glibc",
	addonPath: path.join(__dirname, "prebuilds", "linux-x64-glibc", "chelsea_node.node"),
};
