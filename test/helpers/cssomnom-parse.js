// Jest 29 can't require the ESM-only cssomnom that linkedom 0.18.15 uses.
// Load the installed subpath through Node, as production does.
const nodeRequire = process.getBuiltinModule('node:module').createRequire(__filename)
module.exports = nodeRequire('cssomnom/parse')
