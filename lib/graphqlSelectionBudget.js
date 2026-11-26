import { parse, visit, GraphQLError, Kind } from 'graphql'
import { GqlInputError } from '@/lib/error'

// Limits on the size and shape of one request document, checked before Apollo
// parses and validates it. Keep them above what the largest document the
// application sends needs.
export const SELECTION_BUDGET = Object.freeze({
  maxTokens: 2000,
  maxFields: 600,
  maxExpanded: 3800,
  maxPerResponseName: 40,
  // bounds the guard's own work: every visited selection costs a step,
  // whatever its kind, so fragment structure cannot multiply the walk
  maxVisited: 10000
})

export function assertSelectionBudget (source, budget = SELECTION_BUDGET) {
  if (typeof source !== 'string') return
  try {
    const ast = parse(source, { maxTokens: budget.maxTokens })

    let fields = 0
    visit(ast, {
      Field () {
        if (++fields > budget.maxFields) throw new GqlInputError(`query exceeds the budget of ${budget.maxFields} fields`)
      }
    })

    const fragments = new Map(
      ast.definitions.filter(d => d.kind === Kind.FRAGMENT_DEFINITION).map(d => [d.name.value, d])
    )

    let expanded = 0
    let visited = 0
    // `seen` counts response names for one field collection: the parent
    // selection set plus everything its inline fragments and fragment spreads
    // add to it. `visiting` holds the fragments on the current path, so a
    // fragment that spreads itself terminates here and is reported by Apollo.
    const count = (selectionSet, seen, visiting) => {
      for (const sel of selectionSet.selections) {
        // every visited selection costs the guard work, whatever its kind
        if (++visited > budget.maxVisited) throw new GqlInputError(`query exceeds the work budget of ${budget.maxVisited} selections`)
        if (sel.kind === Kind.FIELD) {
          if (++expanded > budget.maxExpanded) throw new GqlInputError(`query exceeds the budget of ${budget.maxExpanded} selections`)
          const key = sel.alias ? sel.alias.value : sel.name.value
          const n = (seen.get(key) ?? 0) + 1
          seen.set(key, n)
          if (n > budget.maxPerResponseName) throw new GqlInputError(`'${key}' is selected more than ${budget.maxPerResponseName} times in one field collection`)
          if (sel.selectionSet) count(sel.selectionSet, new Map(), visiting)
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          count(sel.selectionSet, seen, visiting)
        } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
          const fragment = fragments.get(sel.name.value)
          if (fragment && !visiting.has(fragment.name.value)) { // unknown fragments are reported by Apollo
            visiting.add(fragment.name.value)
            count(fragment.selectionSet, seen, visiting)
            visiting.delete(fragment.name.value)
          }
        }
      }
    }

    for (const def of ast.definitions) {
      if (def.kind === Kind.OPERATION_DEFINITION) count(def.selectionSet, new Map(), new Set())
    }
  } catch (e) {
    if (e instanceof GqlInputError) throw e
    if (e instanceof GraphQLError && /Parsing aborted/.test(e.message)) throw new GqlInputError(`query is too large (more than ${budget.maxTokens} tokens)`)
    if (e instanceof GraphQLError) return // syntax error: Apollo reports it with locations
    throw new GqlInputError('query is too complex')
  }
}
