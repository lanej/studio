import { Type, type Static, type TSchema } from "typebox";

const id = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" });
const name = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9 ./%()+:-]{0,79}$" });
const revision = Type.Optional(Type.Union([Type.Literal("base"), Type.Literal("head")]));
const commonField = { name, revision };
const labels = Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
  minItems: 1,
  maxItems: 32,
  uniqueItems: true,
});
const field = Type.Union([
  Type.Object(
    {
      ...commonField,
      type: Type.Literal("text"),
      enum: Type.Optional(labels),
      requiredValues: Type.Optional(labels),
    },
    { additionalProperties: false },
  ),
  Type.Object({ ...commonField, type: Type.Literal("code") }, { additionalProperties: false }),
  Type.Object({ ...commonField, type: Type.Literal("link") }, { additionalProperties: false }),
  Type.Object(
    {
      ...commonField,
      type: Type.Literal("number"),
      min: Type.Optional(Type.Number()),
      max: Type.Optional(Type.Number()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...commonField, type: Type.Literal("boolean"), equals: Type.Optional(Type.Boolean()) },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...commonField,
      type: Type.Literal("image"),
      imageKind: Type.Optional(
        Type.Union([Type.Literal("image"), Type.Literal("screenshot"), Type.Literal("diagram")]),
      ),
    },
    { additionalProperties: false },
  ),
]);

export type EvidenceField = Static<typeof field>;

const table = Type.Object(
  {
    id,
    fields: Type.Array(field, { minItems: 1, maxItems: 12 }),
    minRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    coverage: Type.Optional(
      Type.Record(name, labels, {
        minProperties: 1,
        maxProperties: 12,
        additionalProperties: false,
      }),
    ),
    distinct: Type.Optional(
      Type.Array(Type.Array(name, { minItems: 2, maxItems: 12, uniqueItems: true }), {
        maxItems: 8,
      }),
    ),
  },
  { additionalProperties: false },
);

export type EvidenceTable = Static<typeof table>;

// Bounded positive Boolean expressions keep the published schema finite and evaluation predictable.
function group<T extends TSchema>(child: T) {
  const members = Type.Array(child, { minItems: 1, maxItems: 8, uniqueItems: true });

  return Type.Union([
    id,
    Type.Object({ allOf: members }, { additionalProperties: false }),
    Type.Object({ anyOf: members }, { additionalProperties: false }),
  ]);
}

const requirement = group(group(group(id)));

export type EvidenceRequirement =
  | string
  | { allOf: EvidenceRequirement[] }
  | { anyOf: EvidenceRequirement[] };

const commonContract = {
  id,
  paths: Type.Array(Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" }), {
    minItems: 1,
    maxItems: 32,
    uniqueItems: true,
  }),
};
const declarative = Type.Object(
  {
    ...commonContract,
    tables: Type.Array(table, { minItems: 1, maxItems: 12 }),
    require: requirement,
  },
  { additionalProperties: false },
);
const legacy = Type.Object(
  {
    ...commonContract,
    kind: Type.Union([
      Type.Literal("ui"),
      Type.Literal("ui-comparison"),
      Type.Literal("tui"),
      Type.Literal("performance"),
    ]),
  },
  { additionalProperties: false },
);
export const EvidenceContractSchema = Type.Union([declarative, legacy]);

export type EvidenceContract = Static<typeof EvidenceContractSchema>;

export type EvidenceProgram = { tables: EvidenceTable[]; require: EvidenceRequirement };

type LegacyKind = Static<typeof legacy>["kind"];

const text = (name: string): EvidenceField => ({ name, type: "text" });
const number = (name: string, revision: "base" | "head"): EvidenceField => ({
  name,
  type: "number",
  revision,
});
const screenshot = (name: string, revision: "base" | "head"): EvidenceField => ({
  name,
  type: "image",
  imageKind: "screenshot",
  revision,
});

const legacyPrograms = {
  ui: {
    tables: [{ id: "candidate", fields: [text("State"), screenshot("After", "head")] }],
    require: "candidate",
  },
  "ui-comparison": {
    tables: [
      {
        id: "comparison",
        fields: [text("State"), screenshot("Before", "base"), screenshot("After", "head")],
        distinct: [["Before", "After"]],
      },
    ],
    require: "comparison",
  },
  tui: {
    tables: [
      {
        id: "sequence",
        fields: [text("Scenario"), screenshot("Start", "head"), screenshot("End", "head")],
        distinct: [["Start", "End"]],
      },
      {
        id: "recording",
        fields: [text("Scenario"), { name: "Recording", type: "link", revision: "head" }],
      },
    ],
    require: { anyOf: ["sequence", "recording"] },
  },
  performance: {
    tables: [
      {
        id: "benchmark",
        fields: [
          text("Workload"),
          text("Metric"),
          text("Unit"),
          number("Before", "base"),
          number("After", "head"),
          text("Environment"),
          text("Reproduce"),
        ],
      },
    ],
    require: "benchmark",
  },
} satisfies Record<LegacyKind, EvidenceProgram>;

export function evidenceProgram(contract: EvidenceContract): EvidenceProgram {
  if ("kind" in contract) {
    return legacyPrograms[contract.kind];
  }

  return { tables: contract.tables, require: contract.require };
}

export function requirementTables(require: EvidenceRequirement): string[] {
  if (typeof require === "string") {
    return [require];
  }

  return ("allOf" in require ? require.allOf : require.anyOf).flatMap(requirementTables);
}

export function requirementLabel(require: EvidenceRequirement): string {
  if (typeof require === "string") {
    return require;
  }

  const all = "allOf" in require;

  return (
    "(" +
    (all ? require.allOf : require.anyOf).map(requirementLabel).join(all ? " and " : " or ") +
    ")"
  );
}

export function satisfiesEvidence(
  require: EvidenceRequirement,
  present: ReadonlySet<string>,
): boolean {
  if (typeof require === "string") {
    return present.has(require);
  }

  if ("allOf" in require) {
    return require.allOf.every((item) => satisfiesEvidence(item, present));
  }

  return require.anyOf.some((item) => satisfiesEvidence(item, present));
}

export function substantiveEvidenceText(text: string): boolean {
  return (
    /[\p{L}\p{N}]/u.test(text) &&
    !/^(?:tbd|todo|n\/?a|none|unknown|pending|placeholder|not available|replace me)$/iu.test(text)
  );
}

function validLabels(values: string[]): boolean {
  return values.every(
    (value) =>
      value.trim() === value &&
      !/[<>\p{C}\p{Zl}\p{Zp}]/u.test(value) &&
      substantiveEvidenceText(value),
  );
}

export function coverageAxes(table: EvidenceTable): [string, string[]][] {
  return Object.entries(table.coverage ?? {});
}

// Policy validation bounds the expanded matrix to 100 combinations.
export function coverageCombinations(axes: [string, string[]][]): string[][] {
  if (axes.length === 0) {
    return [];
  }

  let combinations: string[][] = [[]];
  for (const [, values] of axes) {
    combinations = combinations.flatMap((prefix) => values.map((value) => [...prefix, value]));
  }
  return combinations;
}

export function validateEvidenceProgram(program: EvidenceProgram): string | undefined {
  const ids = new Set(program.tables.map(({ id }) => id));
  if (ids.size !== program.tables.length) {
    return "Use unique table IDs.";
  }

  const referenced = new Set(requirementTables(program.require));
  if ([...referenced].some((id) => !ids.has(id))) {
    return "Every requirement must reference a declared table ID.";
  }

  if ([...ids].some((id) => !referenced.has(id))) {
    return "Every declared table must occur in the requirement.";
  }

  for (const table of program.tables) {
    const fields = new Map(table.fields.map((field) => [field.name, field]));
    if (
      fields.size !== table.fields.length ||
      new Set(table.fields.map(({ name }) => name.toLowerCase())).size !== fields.size
    ) {
      return "Use unique field names in table " + table.id + ".";
    }

    for (const field of table.fields) {
      if (field.name.trim() !== field.name) {
        return "Trim field names in table " + table.id + ".";
      }

      if (field.type === "text") {
        const location = table.id + "." + field.name;
        if (!validLabels(field.enum ?? []) || !validLabels(field.requiredValues ?? [])) {
          return (
            "Use trimmed, substantive single-line labels for enum and requiredValues in " +
            location +
            "."
          );
        }

        const allowed = field.enum;
        if (
          allowed !== undefined &&
          field.requiredValues?.some((value) => !allowed.includes(value)) === true
        ) {
          return "Required values in " + location + " must belong to its enum.";
        }
      }

      if (
        field.type === "number" &&
        field.min !== undefined &&
        field.max !== undefined &&
        field.min > field.max
      ) {
        return "Invalid numeric range for " + table.id + "." + field.name + ".";
      }
    }
    const axes = coverageAxes(table);
    let size = 1;
    for (const [name, values] of axes) {
      const field = fields.get(name);
      if (field?.type !== "text") {
        return (
          "Coverage in table " + table.id + " must reference declared text fields: " + name + "."
        );
      }

      if (!validLabels(values)) {
        return (
          "Use trimmed, substantive single-line labels for coverage in " +
          table.id +
          "." +
          name +
          "."
        );
      }

      const allowed = field.enum;
      if (allowed !== undefined && values.some((value) => !allowed.includes(value))) {
        return "Coverage values in " + table.id + "." + name + " must belong to its enum.";
      }

      size *= values.length;
      if (size > 100) {
        return "Coverage in table " + table.id + " must not exceed 100 combinations.";
      }
    }
    for (const distinct of table.distinct ?? []) {
      const types = distinct.map((name) => fields.get(name)?.type);
      if (types.includes(undefined) || new Set(types).size !== 1) {
        return (
          "Distinct groups in table " +
          table.id +
          " must reference declared fields of the same type."
        );
      }

      const axisValues = axes
        .filter(([name]) => distinct.includes(name))
        .flatMap(([, values]) => values);
      if (new Set(axisValues).size !== axisValues.length) {
        return "Coverage in table " + table.id + " conflicts with a distinct group.";
      }
    }
  }
  return undefined;
}
