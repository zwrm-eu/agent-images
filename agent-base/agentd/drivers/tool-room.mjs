// Which deferred connector tools (#2026) stay declared to the model. pi's
// tool_search only ever adds tools, and each is sent with every request: 39
// tools of two connectors grew a chat by 100k tokens in a minute, and a
// compaction could not shrink it, since tools are no part of the conversation.
// So the loaded ones share a budget, in which a new one takes the place of the
// one used longest ago, and a compaction drops those its kept part doesn't use.

const TOOL_SEARCH = 'tool_search'

// declaredSize is what a tool adds to a request, in characters of JSON.
export function declaredSize(tool) {
  return JSON.stringify({ name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? {} }).length
}

// loadedToolNames returns the tools tool_search loaded in a pi session's
// branch that are still in use, the one used longest ago first: since the last
// compaction, those loaded or used in what it kept or after it. A call that
// failed is no use: the model may have called one that was put away.
//
// It is also how a resumed session gets its tools back: pi records the declared
// tools in the transcript but restores them only when navigating the session
// tree. Only what tool_search loaded: a chat from before a server was deferred
// declared all of its tools, and must not get them back.
export function loadedToolNames(entries) {
  const list = entries ?? []
  const compaction = list.findLast((e) => e?.type === 'compaction')
  const kept = compaction ? list.findIndex((e) => e?.id !== undefined && e.id === compaction.firstKeptEntryId) : 0
  const from = kept >= 0 ? kept : list.indexOf(compaction)
  const loaded = new Set()
  const used = new Set()
  const use = (name) => { used.delete(name); used.add(name) }
  for (const [i, e] of list.entries()) {
    const m = e?.type === 'message' ? e.message : undefined
    if (m?.role === 'toolResult' && m.toolName === TOOL_SEARCH && !m.isError) {
      for (const name of names(m.details?.unloaded)) { loaded.delete(name); used.delete(name) }
      // Best match first, so it is the last to go.
      for (const name of names(m.details?.loaded).reverse()) {
        loaded.add(name)
        if (i >= from) use(name)
      }
    } else if (m?.role === 'toolResult' && !m.isError && i >= from && loaded.has(m.toolName)) {
      use(m.toolName)
    }
  }
  return [...used]
}

function names(list) {
  return Array.isArray(list) ? list.filter((n) => typeof n === 'string') : []
}

// ToolRoom holds the loaded tools of one session.
export class ToolRoom {
  #sizes = new Map()
  #budget = 0
  // Longest unused first.
  #loaded = new Set()

  // hold names the deferred tools and the characters the loaded ones may take.
  // Every other tool is none of the room's business.
  hold(tools, budget) {
    this.#sizes = new Map(tools.map((t) => [t.name, declaredSize(t)]))
    this.#budget = budget
    return this
  }

  get loaded() {
    return [...this.#loaded]
  }

  has(name) {
    return this.#sizes.has(name)
  }

  // used notes a call that worked, which makes a tool the last to go.
  used(name) {
    if (this.#loaded.delete(name)) this.#loaded.add(name)
  }

  // load adds tools, the best match first, and drops what no longer fits. The
  // best match always stays, however large it is.
  load(matches) {
    const best = matches.filter((name) => this.has(name))
    return this.#fit([...this.#loaded].filter((name) => !best.includes(name)), best)
  }

  // reset makes the loaded tools the branch's: at the start and once compacted.
  reset(entries) {
    return this.#fit(loadedToolNames(entries).filter((name) => this.has(name)), [])
  }

  #fit(older, best) {
    const before = new Set([...this.#loaded, ...best])
    const next = []
    let room = this.#budget
    for (const name of [...best, ...older.reverse()]) {
      const size = this.#sizes.get(name)
      if (size > room && next.length > 0) continue
      next.push(name)
      room -= size
    }
    this.#loaded = new Set(next.reverse())
    return { unloaded: [...before].filter((name) => !this.#loaded.has(name)) }
  }

  // active is a session's active tool names with the loaded ones as they are now.
  active(current) {
    return [...new Set([...current.filter((name) => !this.has(name)), TOOL_SEARCH, ...this.#loaded])]
  }

  // extension wraps pi's own tool_search (createToolSearchExtension) and keeps
  // the session's tools to the room.
  extension(createToolSearchExtension) {
    return (pi) => {
      let search = null
      const tools = {
        getActiveTools: () => pi.getActiveTools(),
        getAllTools: () => pi.getAllTools(),
        // pi activates the matches on top of what is active.
        setActiveTools: (next) => {
          const active = pi.getActiveTools()
          const matches = next.filter((name) => !active.includes(name))
          const { unloaded } = this.load(matches)
          search = {
            unloaded: unloaded.filter((name) => !matches.includes(name)),
            left: matches.filter((name) => unloaded.includes(name)),
          }
          // A user's own extension may have tools to find too.
          pi.setActiveTools(this.active(next))
        },
        registerTool: (tool) => pi.registerTool({
          ...tool,
          execute: async (...args) => {
            search = null
            // pi searches and loads before it first yields, so a search running
            // beside this one has its own turn at the room.
            const running = tool.execute(...args)
            const did = search
            return withRoom(await running, did)
          },
        }),
      }
      createToolSearchExtension()(tools)
      pi.on('tool_result', (ev) => { if (!ev.isError) this.used(ev.toolName) })
      pi.on('session_compact', (_ev, ctx) => {
        const { unloaded } = this.reset(ctx.sessionManager.getBranch())
        if (unloaded.length > 0) pi.setActiveTools(this.active(pi.getActiveTools()))
      })
    }
  }
}

// withRoom tells the model what a search left out or put away, and records it
// for loadedToolNames.
function withRoom(result, did) {
  if (!did || did.unloaded.length + did.left.length === 0) return result
  const loaded = names(result.details?.loaded).filter((name) => !did.left.includes(name))
  const notes = []
  if (did.left.length > 0) {
    notes.push(`Not loaded after all, for lack of room: ${did.left.join(', ')}. To use one, load it by its exact name with limit 1.`)
  }
  if (did.unloaded.length > 0) {
    notes.push(`Unloaded to make room: ${did.unloaded.join(', ')}. Search again for one you still need.`)
  }
  return {
    ...result,
    content: [...result.content, { type: 'text', text: notes.join('\n') }],
    details: { ...result.details, loaded, unloaded: did.unloaded },
  }
}
