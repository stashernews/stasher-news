// Jest 29 can't require the ESM-only parser from LinkeDOM's CommonJS dependency.
// Load the installed parser through Node, as production does.
const nodeRequire = process.getBuiltinModule('node:module').createRequire(__filename)
module.exports = nodeRequire('css-what')
