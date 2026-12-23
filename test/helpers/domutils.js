// Jest 29 can't require the ESM-only domutils 4 forced by the security floors.
// Load the installed module through Node, as production does.
const nodeRequire = process.getBuiltinModule('node:module').createRequire(__filename)
module.exports = nodeRequire('domutils')
