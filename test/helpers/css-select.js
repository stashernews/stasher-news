// Jest 29 can't require the ESM-only css-select 7 that linkedom 0.18.15 uses.
// Load the installed module through Node, as production does.
const nodeRequire = process.getBuiltinModule('node:module').createRequire(__filename)
module.exports = nodeRequire('css-select')
