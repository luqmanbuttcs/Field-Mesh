# FieldMesh capability map

| Capability | Responsibility | Depends on |
|---|---|---|
| identity | Sign in, role checks, organization scoping | — |
| work-orders | Create assignments, read progress, manage checklists | identity |
| offline-workspace | Cache assigned work, queue edits and evidence, sync and resolve conflicts | identity, work-orders |

Build order: identity → work-orders → offline-workspace.

The MVP supports one seeded organization with manager and technician accounts. It is a course-project foundation, not a production multi-tenant SaaS release.
