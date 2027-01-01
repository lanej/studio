# Review evidence contract cookbook

Use these examples as entries in `evidenceContracts` in the version 3 [review-intake policy](pr-review-planning.md#path-triggered-evidence-contracts). Each block is one complete contract. Start with the [shipped policy](../src/publication/default-review-intake.json), copy only applicable contracts, and change the globs and required values to match actual application surfaces. The examples are illustrative policies, not evidence of a particular project's behavior.

## Repository-aware initialization

Run `publisher pr init` in a Git repository to create the publication contract, instructions, and, if absent, `.publisher/review-intake.json`. It seeds the shipped review levels and compatible legacy scoped rules, then selects the applicable first six recipes below with detected path globs. Initialization does not stage, commit, push, fetch, start the daemon, run project commands, or invoke a model for detection. Use `publisher pr init --no-review-intake` to install only the publication contract; `pr guidance refresh` does not seed review intake. An existing review intake file (including an indexed but locally missing file) is preserved byte-for-byte. Inspect the emitted `reviewIntake` result: `created`, `preserved`, `disabled`, or `unavailable`. For created policies it includes detected contracts, their observed signals, verification configuration paths and any skipped detection reasons. Even with no confident signals, initialization seeds the base review policy with no path-specific contracts.

Detection uses regular stage-zero Git index entries and bounded local blob reads of package manifests, Viewrule configuration and candidate Kubernetes manifests. Stage the relevant sources/config first; unstaged and untracked content, symlinked manifests/configuration, submodules, vendor/build/generated, documentation, fixtures, and examples do not provide detection signals. Invalid or unreadable manifests, unmerged indexes, overlarge indexes and too many path scopes are reported or skipped, not widened to repository-wide contracts. Manifest lookup respects the nearest package boundary, including separately rooted packages in monorepos. Generated globs cover observed directories and file extensions (benchmark and migration directories may be recursive); review the paths for future files and broaden them deliberately if appropriate. Without a usable Viewrule configuration, a single detected contract per capability combines paths across package roots, so reviewers still need to judge coverage of each changed surface. Independently configured Viewrule applications receive separate web UI contracts.

| Detection | Default recipe |
| --- | --- |
| Web dependency (React, Vue, Svelte, Angular, Preact, Solid, Next) plus JSX, component or stylesheet paths, or valid Viewrule viewport settings plus obvious web UI source paths | Web UI with before/after coverage for configured Viewrule viewports, or desktop and mobile by default |
| OpenTUI, Ink, Blessed, Bubble Tea or Ratatui dependency plus terminal/UI-specific paths | Terminal UI |
| Source files inside bench/benches/benchmark/benchmarks directories or explicit benchmark filenames | Performance |
| SQL migration files or numbered source migrations in migrate/migrations directories | Migrations |
| Protobuf files or named OpenAPI/Swagger specifications | API compatibility |
| Terraform files or Kubernetes YAML with apiVersion and kind in k8s/kubernetes directories | Infrastructure |

Tracked GitHub workflow and browser/test configuration paths are reported as verification context. Publisher also reports bounded, literal GitHub Actions matrix axes under `observedWorkflowAxes`; these are raw declarations, not expanded combinations (dynamic expressions, include/exclude, and conditions are not evaluated). For detected web UI without usable Viewrule settings, Publisher installs desktop and mobile coverage as a deliberate default, even without a browser test configuration. This is a starting policy, not proof of supported devices. It does not execute configuration or automatically expand unrelated workflow axes into evidence requirements. Edit the generated viewport values for desktop-only or other supported layouts; use the responsive recipe with the detected path globs to add a theme dimension rather than requiring both tables. Design-token and authorization recipes remain explicit opt-ins. There are no automatic artifact uploads. Use accessible, existing evidence links, redacted screenshots and reproducible commands. [Evidence producers](pr-review-planning.md#evidence-producers) can turn saved tool output (including Viewrule comparisons) into validated table rows.

### Viewrule-aware viewport coverage

If the Git index contains a regular version 1 [Viewrule configuration](https://github.com/lanej/viewrule) at `.ui-review/config.json` (at the repository root or under an application), Publisher uses its exact configured viewport names in the web UI comparison table. A configured project can also seed a web UI contract from obvious HTML, JSX, component and stylesheet paths without a recognized frontend dependency. A desktop-only configuration with a viewport named `ultrawide` requires only that viewport; Viewrule's standard desktop, wide, large, 4k and mobile configuration requires all five. The configuration is a detection signal, not proof of a rendered review.

Each detected UI path uses the nearest indexed Viewrule project. Separate configurations have separate scoped contracts (a single web UI contract retains the ID `web-ui`; multiple configured projects use path-derived IDs). A missing, linked, unreadable, unsupported or malformed nearer configuration retains the desktop/mobile fallback for dependency-detected UI rather than borrowing an ancestor's matrix. Exact page viewport inclusion/exclusion and the universal wildcard restrict coverage to viewport names used by at least one configured page. Complex page selectors are not expanded; all configured names are retained with a calibration note. Publisher does not infer page/checkpoint combinations, translate Viewrule's source path or review-scope selectors into Publisher globs, or inspect the full Viewrule contract. Review the detected path scopes and matrix before committing; if no single page covers it, combine valid rows across representative pages with the generic manifest or manual tables. Workflow axes remain advisory.

Only the initial policy is seeded. Changes to Viewrule settings do not automatically rewrite existing Publisher policy, and `--no-review-intake` remains the opt-out. Commit the policy to the target branch for it to take effect; adapt existing policy explicitly when viewports change.

Detection is deliberately bounded: 2 MiB of index output / 20,000 index entries, 64 manifests, 32 candidate Kubernetes YAML files, 16 Viewrule configurations (32 viewport names per config) and 16 workflow files, 64 KiB per blob, 32 globs per contract, 24 contracts and 16 KiB total policy. Check the JSON before committing it to the target branch; only then do the review intake gates take effect. Adapt the word budgets for required evidence and avoid costly globs. Never commit a generated requirement that the contributors cannot reasonably satisfy.

## Recipes

### Web UI

Compare a representative affected state at the merge base and candidate head for both desktop and mobile; each viewport needs a valid row with distinct before/after screenshots (four screenshot entries total). Additional viewport rows are allowed. Publisher checks labels and image references, not image contents or viewport provenance. For entirely new states, capture what the prior interface showed or adapt the contract to candidate-only screenshots. Desktop and mobile are fallback defaults, not immutable constraints: Viewrule settings can supply the initial matrix, and you can edit coverage values to match the application.

```json
{
  "id": "web-ui",
  "paths": [
    "web/src/**/*.tsx",
    "web/src/**/*.css",
    "!**/*.test.*",
    "!**/*.spec.*"
  ],
  "tables": [
    {
      "id": "comparison",
      "fields": [
        {
          "name": "State",
          "type": "text"
        },
        {
          "name": "Viewport",
          "type": "text"
        },
        {
          "name": "Before",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "base"
        },
        {
          "name": "After",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "head"
        }
      ],
      "distinct": [
        [
          "Before",
          "After"
        ]
      ],
      "coverage": {
        "Viewport": [
          "desktop",
          "mobile"
        ]
      }
    }
  ],
  "require": "comparison"
}
```

### Terminal UI

Show the start/end of an interaction or a recording. Use explicitly labeled screenshot alt text and a descriptive HTTPS recording link.

```json
{
  "id": "terminal-ui",
  "paths": [
    "src/tui/**",
    "!**/*_test.go"
  ],
  "tables": [
    {
      "id": "sequence",
      "fields": [
        {
          "name": "Scenario",
          "type": "text"
        },
        {
          "name": "Start",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "head"
        },
        {
          "name": "End",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "head"
        }
      ],
      "distinct": [
        [
          "Start",
          "End"
        ]
      ]
    },
    {
      "id": "recording",
      "fields": [
        {
          "name": "Scenario",
          "type": "text"
        },
        {
          "name": "Recording",
          "type": "link",
          "revision": "head"
        }
      ]
    }
  ],
  "require": {
    "anyOf": [
      "sequence",
      "recording"
    ]
  }
}
```

### Performance

Include a matched workload, metric, unit, environment and reproduction command. Numeric values are facts claimed by the author; Publisher does not verify workload equivalence or calculate a speedup.

```json
{
  "id": "performance",
  "paths": [
    "benchmarks/**",
    "**/*.bench.ts"
  ],
  "tables": [
    {
      "id": "benchmark",
      "fields": [
        {
          "name": "Workload",
          "type": "text"
        },
        {
          "name": "Metric",
          "type": "text"
        },
        {
          "name": "Unit",
          "type": "text"
        },
        {
          "name": "Before",
          "type": "number",
          "revision": "base"
        },
        {
          "name": "After",
          "type": "number",
          "revision": "head"
        },
        {
          "name": "Environment",
          "type": "text"
        },
        {
          "name": "Reproduce",
          "type": "code"
        }
      ]
    }
  ],
  "require": "benchmark"
}
```

### Database migrations

Supply the exact validation command, result and recovery strategy. If a migration is irreversible, describe the feasible forward recovery rather than claiming rollback works.

```json
{
  "id": "migration",
  "paths": [
    "db/migrations/**/*.sql"
  ],
  "tables": [
    {
      "id": "migration",
      "fields": [
        {
          "name": "Migration",
          "type": "text"
        },
        {
          "name": "Verify",
          "type": "code",
          "revision": "head"
        },
        {
          "name": "Result",
          "type": "text"
        },
        {
          "name": "Recovery",
          "type": "text"
        }
      ]
    }
  ],
  "require": "migration"
}
```

### API compatibility

Provide the checked API surface, actual compatibility command and result, and consumer impact. The evaluator does not run the command.

```json
{
  "id": "api-compatibility",
  "paths": [
    "proto/**/*.proto",
    "api/openapi.yaml"
  ],
  "tables": [
    {
      "id": "compatibility",
      "fields": [
        {
          "name": "Surface",
          "type": "text"
        },
        {
          "name": "Check",
          "type": "code",
          "revision": "head"
        },
        {
          "name": "Result",
          "type": "text"
        },
        {
          "name": "Consumer impact",
          "type": "text"
        }
      ]
    }
  ],
  "require": "compatibility"
}
```

### Infrastructure

Link to a readable Terraform plan, Kubernetes diff or equivalent preview. State the affected environment, expected impact and recovery.

```json
{
  "id": "infrastructure",
  "paths": [
    "infra/**/*.tf",
    "k8s/**/*.yaml"
  ],
  "tables": [
    {
      "id": "preview",
      "fields": [
        {
          "name": "Environment",
          "type": "text"
        },
        {
          "name": "Preview",
          "type": "link",
          "revision": "head"
        },
        {
          "name": "Impact",
          "type": "text"
        },
        {
          "name": "Recovery",
          "type": "text"
        }
      ]
    }
  ],
  "require": "preview"
}
```

### Responsive UI matrix

Replace the default web UI contract with this recipe to require both desktop and mobile in light and dark themes: four valid before/after comparison rows. Extra tablet rows are allowed. Choose real viewport/theme labels; do not apply this recipe when the UI supports only a single theme.

```json
{
  "id": "responsive-ui",
  "paths": [
    "web/src/components/**"
  ],
  "tables": [
    {
      "id": "comparison",
      "fields": [
        {
          "name": "Viewport",
          "type": "text",
          "enum": [
            "desktop",
            "mobile",
            "tablet"
          ]
        },
        {
          "name": "Theme",
          "type": "text",
          "enum": [
            "light",
            "dark"
          ]
        },
        {
          "name": "Before",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "base"
        },
        {
          "name": "After",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "head"
        }
      ],
      "distinct": [
        [
          "Before",
          "After"
        ]
      ],
      "coverage": {
        "Viewport": [
          "desktop",
          "mobile"
        ],
        "Theme": [
          "light",
          "dark"
        ]
      }
    }
  ],
  "require": "comparison"
}
```

### Design tokens and themes

Require both light and dark theme values across valid comparison rows. Adapt required values and paths to the supported themes.

```json
{
  "id": "design-tokens",
  "paths": [
    "design/tokens/**"
  ],
  "tables": [
    {
      "id": "themes",
      "fields": [
        {
          "name": "Theme",
          "type": "text",
          "requiredValues": [
            "light",
            "dark"
          ]
        },
        {
          "name": "Before",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "base"
        },
        {
          "name": "After",
          "type": "image",
          "imageKind": "screenshot",
          "revision": "head"
        }
      ],
      "distinct": [
        [
          "Before",
          "After"
        ]
      ]
    }
  ],
  "require": "themes"
}
```

### Authorization

Separate required allow and deny cases so the evaluator enforces the claimed Boolean outcomes. Use the actual roles and actions; Publisher cannot establish that a real permission check ran.

```json
{
  "id": "authorization",
  "paths": [
    "src/authz/**"
  ],
  "tables": [
    {
      "id": "reader",
      "fields": [
        {
          "name": "Role",
          "type": "text",
          "enum": [
            "reader"
          ]
        },
        {
          "name": "Action",
          "type": "text",
          "requiredValues": [
            "read"
          ],
          "enum": [
            "read"
          ]
        },
        {
          "name": "Allowed",
          "type": "boolean",
          "equals": true,
          "revision": "head"
        },
        {
          "name": "Verify",
          "type": "code"
        }
      ]
    },
    {
      "id": "denied",
      "fields": [
        {
          "name": "Role",
          "type": "text",
          "enum": [
            "reader"
          ]
        },
        {
          "name": "Action",
          "type": "text",
          "requiredValues": [
            "write"
          ],
          "enum": [
            "write"
          ]
        },
        {
          "name": "Allowed",
          "type": "boolean",
          "equals": false,
          "revision": "head"
        },
        {
          "name": "Verify",
          "type": "code"
        }
      ]
    },
    {
      "id": "editor",
      "fields": [
        {
          "name": "Role",
          "type": "text",
          "enum": [
            "editor"
          ]
        },
        {
          "name": "Action",
          "type": "text",
          "enum": [
            "read",
            "write"
          ],
          "requiredValues": [
            "read",
            "write"
          ]
        },
        {
          "name": "Allowed",
          "type": "boolean",
          "equals": true,
          "revision": "head"
        },
        {
          "name": "Verify",
          "type": "code"
        }
      ]
    }
  ],
  "require": {
    "allOf": [
      "reader",
      "denied",
      "editor"
    ]
  }
}
```
