This document is read only.

# Architecture

**Read [ARCHITECTURE.md](ARCHITECTURE.md) before doing any structural work.** It is the map of the repository, it should document: 
What lives where, what each part is responsible for, what technology is used, how the pieces interact and how it is hosted.
It should be an overview of the repository's architecture so that things can be found easily and understand the project structure at a glance.
If the document doesn't exist, create it with the respective information.
Allways keep the document updated as the architecture evolves.

### Finer details
Document finer details in a "DESIGN.md" file for each part of the project that requires deeper explanation beyond the high-level architecture.

### Recording caveats and compromises

When you knowingly ship a shortcut, workaround, partial implementation or disabled feature, **add a row to the caveats register — the last section of [ARCHITECTURE.md](ARCHITECTURE.md)** — do not leave it only in a commit message or a code comment. Refer to it by name rather than by number: sections get renumbered, and a stale cross-reference sends the next reader nowhere.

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
- Errors tell the caller what it did wrong, never the searched data: an application may show or log them.
- A query and the values are untrusted: no input may crash the process, read outside its memory or take unbounded time.
- SQL the library gives has placeholders for everything that comes from a query.
- Never log sensitive data. This includes passwords, tokens, credit card numbers, personally identifiable information (PII), etc.

## Releases
- jnsl is a library that many projects use. Never build in the needs, words or language of one of them: a default follows an international standard or does nothing special, and anything else is an option the caller gives.
- Every language version must give the same answers. A change to what the search answers is made in every version, with cases in the shared suite, before it is released.
- Before every release, run `git fetch --all --prune`, compare the working branch with its remote, and run `node tests/run-all.mjs` for every version.
- A published version is never changed: a correction is a new version.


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
- always follow semantic versioning.