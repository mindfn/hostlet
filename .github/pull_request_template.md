## Summary

- What does this PR change and why?

## Boundary Check

- [ ] Respects the microkernel boundary (no adapter/plugin-specific branching in `src/core/`, domain logic stays in plugins)
- [ ] Follows the 3-layer console PDL separation if touching `console/`
- [ ] Adds no unnecessary runtime dependencies and keeps TypeScript erasable

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `node --conditions=source src/main.ts --home <tmp> --check`
- Additional manual / isolated host checks (if applicable):
