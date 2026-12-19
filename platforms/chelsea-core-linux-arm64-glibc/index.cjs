"use strict";

/**
 * chelsea-core-linux-arm64-glibc 0.1.1 - Linux arm64 (glibc) native prebuild for chelsea-core.
 *
 * This package only carries the reviewed native binaries. The
 * JavaScript loader in chelsea-core resolves the addon through
 * prebuilds/linux-arm64-glibc/chelsea_node.node in this package. Requiring this
 * entry point returns the addon path without loading the binary.
 */
const path = require("node:path");

module.exports = {
	platformTag: "linux-arm64-glibc",
	addonPath: path.join(__dirname, "prebuilds", "linux-arm64-glibc", "chelsea_node.node"),
};
