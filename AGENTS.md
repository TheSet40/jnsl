
# Architecture

**Read [ARCHITECTURE.md](ARCHITECTURE.md) before doing any structural work.** It is the map of this repository: what lives where, the engine/game seam, how a frame flows from `Application` to the renderer, the contracts that fail silently, and links to the topic documents under `docs/architecture/`. Read the topic document before changing that topic.
If the document doesn't exist, create it and add an overview of the repository's architecture.

Consult them when you need to:
- find where something lives, or which package owns a concern
- understand how the engine and a game talk to each other — through `Scene`, the `Context` (`UserSettings`, `FrameInfo`, `Commands`) and the `Game` interface, and deliberately nothing else
- add a mesh, an instanced layer, a texture, a tile kind or a whole game end-to-end
- check whether a problem you just hit is already a known caveat ([docs/caveats.md](docs/caveats.md))

### Keeping the architecture documents current

Update **the document that holds the topic** in the same change that makes it wrong (the map, ARCHITECTURE.md, if the change is to what lives where, the seam or a silent contract). Specifically:

- An executable, engine package or game is added, removed or renamed
- The engine/game seam changes — anything added to `Game`, `Scene`, `SceneRendering` or the `Context` (`UserSettings`, `FrameInfo`, `Commands`)
- A folder convention changes, or a new top-level folder appears
- A rendering pass, shader or framebuffer is added or reordered
- A contract that fails **silently** changes: instance `revision`, `Grid::setWall`, asset lists in `CMakeLists.txt`, the model/texture loaders
- A file format gains a version or a record (`sceneFile`, `.rrb` boards, `.course` files)
- The steps to add a mesh, layer, tile kind, board or game change
- The demo's regression numbers move (draw calls, triangles, the camera pose `PERFORMANCE.md` was measured from)

Each document states what is true now. History belongs in git and in `releases/`; measurements in `notes/performance.md`.

### Recording caveats and compromises

When you knowingly ship a shortcut, workaround, partial implementation or disabled feature, **add a row to the caveats register, [docs/caveats.md](docs/caveats.md)** — do not leave it only in a commit message or a code comment. Refer to it by name rather than by number: sections get renumbered, and a stale cross-reference sends the next reader nowhere.

Each entry needs a file reference, a one-line reason it matters, and a severity:

- 🔴 exploitable or data-losing
- 🟠 broken or silently disabled behaviour
- 🟡 a deliberate design compromise with a real cost
- ⚪ hygiene / dead code

If the compromise was made *because* the correct fix was too large, say so — that is the information a future reader needs. Remove the row when you fix it. The register is not a general TODO list; it is for things that would surprise someone reading the code.



### 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

- State assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them — don't pick silently unless one option scales mutch better than the others.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No abstractions for single-use code.
- No error handling for impossible scenarios.
- Follow YAGNI priciples wherever possible unless told otherwise.

**The test:** Would a senior engineer say this is overcomplicated? If yes, simplify.

### 3. Focus
- when implementing new functionality, consider the performance impact and how the performance scales with data size.
- if the performance impact is large, consider if the changes improve the dynamisity or error rate of the system enough to warrant the change, if not then ask.  



## Security Guidelines
- Never hardcode secrets in configuration files. All sensitive values must be injected via environment variables or a secrets manager.
- Never expose internal exception messages, stack traces, or system details to API consumers.** This prevents information disclosure that attackers could exploit.
- Always validate and sanitize user input at system boundaries.
- Always use parameterized queries. Never concatenate user input into SQL.
- Never log sensitive data. This includes passwords, tokens, credit card numbers, personally identifiable information (PII), etc.

## Live deployment
- Before every live publish, run `git fetch --all --prune`, compare the working branch with its remote, and verify the current live hashes/content.
- Never deploy over changes that exist only live. Reconcile, commit and push those changes first.
- After deployment, verify live content against the deployed commit hash.


### ✅ Always
- Always prioritize self describing code over comments
- Organize code by domain package, not by technical layer



### 🚫 Never
- Commit secrets, API keys, or credentials without asking first and only ask when nessesary



# Task execution plan
Important: Always plan the task step by step before writing code. Ask for permission to proceed with the plan if there are any complex steps or more than 2 Intermediate steps.
Important: Before proceeding with the plan or making changes, create a new file named `.agent/{date}-plans/name-of-the-task.md` in the git repository root, if not in a git repo ask where to put the file. Based on the approved plan, list all necessary implementation steps as GitHub-style checkboxes (`- [ ] Step Description`). Use sub-bullets for granular details within each main step.

- Plans should be detailed enough to execute without ambiguity
- Each task in the plan must include at least one validation test to verify it works
- Assess complexity and single-pass feasibility - can an agent realistically complete this in one go?
- Include a complexity indicator at the top of each plan:
✅ Simple - Single-pass executable, low risk
⚠️ Intermediate - May need iteration, some complexity
🔴 Complex - Break into sub-plans before executing


**After you successfully complete each step, update the `.agent/{date}-plans/name-of-the-task.md` file by changing the corresponding checkbox from `- [ ]` to `- [x]`. to mark the step as complete**
Announce which step you are starting.

### Code Rules
- always use double quotes when possible and always use semicolons
- always use curly braces for all control flow statements, even if they are single
- always use camelcase when naming things,
- always write code and comments in english
