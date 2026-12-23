// Jest 29 resolves htmlparser2 10 to its TypeScript source and then to the
// ESM-only domutils 4. Load the installed CommonJS build through Node, as
// production does.
const nodeRequire = process.getBuiltinModule('node:module').createRequire(__filename)
module.exports = nodeRequire('htmlparser2')
