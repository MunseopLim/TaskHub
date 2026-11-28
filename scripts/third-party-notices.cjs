// License notices for the npm packages esbuild bundled. The VSIX and the CLI tarball each ship one built from their own bundles.
const fs = require('node:fs');
const path = require('node:path');

/** Package folders (relative to the build root) that contributed at least one input to the given esbuild metafiles. */
function bundledPackages(metafiles) {
    const packages = new Set();
    for (const meta of metafiles) {
        for (const input of Object.keys(meta.inputs)) {
            // esbuild writes metafile paths with forward slashes on every OS; nested node_modules keep the innermost package.
            const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
            if (match) { packages.add(match[1]); }
        }
    }
    return Array.from(packages);
}

/** One `name version` header plus the license text per bundled package, sorted by name; identical copies appear once. */
function buildNotices(root, metafiles) {
    const notices = new Map();
    for (const location of bundledPackages(metafiles)) {
        const folder = path.join(root, location);
        const license = fs.readdirSync(folder).find(name => /^licen[sc]e(?:\.\w+)?$/i.test(name));
        if (!license) { throw new Error('Missing bundled license in ' + location); }
        const { name, version } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
        notices.set(name + ' ' + version, fs.readFileSync(path.join(folder, license), 'utf8'));
    }
    return Array.from(notices.keys()).sort().map(header => header + '\n' + notices.get(header)).join('\n\n');
}

module.exports = { bundledPackages, buildNotices };
