//! Diagram authoring guidance for an agent composing a focused PR explanation.

use serde_json::{Value, json};

fn authoring_review() -> Value {
    json!({
        "rule":"Represent an HTTP call as a connection. Keep a local block only when it explains a distinct decision, transformation, state change, orchestration, or outcome beyond that connection.",
        "question":"Does each block explain something its connections do not already communicate?",
        "example": {
            "redundant":{"step":"Fetch price","connection":"GET /quote → Pricing API","problem":"The step only restates the request already shown by the connection."},
            "improved":{"step":"Return quote","summary":"Send the Pricing response back to the caller.","connection":"GET /quote → Pricing API","reason":"The block explains the local outcome; the connection explains how its data is obtained."},
            "meaningful_request_step":{"step":"Check availability","reason":"Keep the step when it explains the PR's new prerequisite or ordering before quoting."}
        },
        "checks":[
            "Select the few responsibilities that explain this PR. Detection candidates are evidence, not a required list of diagram blocks.",
            "Merge a request-only wrapper into the meaningful step it supports. Do not replace it with vague filler or ban words such as fetch; a request step can explain meaningful orchestration.",
            "Keep connection labels for HTTP details or outcomes that the destination title does not already communicate. Review semantic redundancy before publishing."
        ]
    })
}

/// Return native presentation guidance without choosing the explanation's contents.
pub fn guidance() -> Value {
    json!({
        "format": "native-svg",
        "theme": "dark",
        "guidance_command": "one-sheet style",
        "render_command": "one-sheet render ANALYSIS_DIR --request STORY.json --output DIAGRAM_DIR",
        "defaults": {"width":crate::render::DEFAULT_WIDTH,"direction":"auto","body_font_size":14,"body_line_height":21,"edge_font_size":14,"edge_line_height":21,"font":"Mona Sans"},
        "inline_code": {"syntax":"Backtick-delimited code spans in titles, summaries, group titles, and edge labels", "font":"Monaspace Neon Frozen", "wrapping":"Code spans are indivisible; use short identifiers. Unmatched backticks are literal."},
        "code_font_license": {"name":"SIL Open Font License 1.1","notice":include_str!("../assets/fonts/MONASPACE-OFL.txt")},
        "edge_roles": {"flow":"Solid arrow: main narrative flow", "branch":"Solid arrow with required outcome label", "retry":"Return connection to an explicitly authored earlier stage", "reference":"Dotted open arrow: supporting reference"},
        "roles": {"logic":"Code square: computation or transformation", "decision":"Diamond: condition with labeled exits", "database":"Cylinder: persistent storage", "external-service":"Server: an external service interaction", "delay":"Clock: a wait or backoff"},
        "icon_license": {"name":"MIT", "notice":include_str!("../assets/icons/OCTICONS-LICENSE.txt")},
        "font_license": {"name":"SIL Open Font License 1.1","notice":include_str!("../assets/fonts/OFL.txt")},
        "interaction_query_command": "one-sheet map ANALYSIS_DIR --kind interactions",
        "node_kinds": {"step":"Default: a local behavioral step", "participant":"An external service or supporting system, shown as a compact card"},
        "authoring_review": authoring_review(),
        "reference_context": "Use focus reference_context to investigate receiver members and explicit callback pass/store/invocation facts. Candidates are possible source targets, not resolved calls or observed execution. Follow supporting facts and source citations; an empty or unavailable page does not establish absent behavior. Author conceptual connections only after checking the evidence, and cite declaration or syntax IDs rather than reference-context IDs.",
        "interaction_template": {
            "version":1,"analysis_id":"ANALYSIS_ID","title":"Explain the new service dependency",
            "nodes":[
                {"id":"lookup","title":"Check availability","status":"added"},
                {"id":"inventory","kind":"participant","role":"external-service","title":"Inventory API","summary":"Availability provider."}
            ],
            "edges":[{"from":"lookup","to":"inventory","kind":"conceptual","role":"flow","http_method":"GET","label":"/availability","status":"added","evidence_ids":["HTTP_CALL_EVIDENCE_ID"]}],
            "groups":[{"id":"checkout","title":"Checkout service","node_ids":["lookup"]}]
        },
        "excerpt_template": {"evidence_id":"SOURCE_EVIDENCE_ID","revision":"after","start_line":1,"text":"EXACT_SOURCE_TEXT"},
        "template": {
            "version":1,
            "analysis_id":"ANALYSIS_ID",
            "title":"Explain the change",
            "nodes":[
                {"id":"entry","title":"Changed responsibility","role":"logic","summary":"Describe the meaningful behavior change.","status":"changed","evidence_ids":["DECLARATION_ID"]},
                {"id":"context","title":"Supporting component","summary":"Explain the relevant retained context.","status":"context","evidence_ids":["CONTEXT_DECLARATION_ID"]}
            ],
            "edges":[{"from":"entry","to":"context","kind":"conceptual","role":"flow","label":"Explain the relationship"}],
            "groups":[]
        },
        "recommendations":[
            "Review every block against authoring_review: an HTTP call is a connection, and a local block must add a distinct responsibility beyond its connections. Author the explanation before rendering; the renderer preserves the authored topology and does not remove semantic duplicates.",
            "Keep the local flow primary. Use kind: participant for remote systems; the external-service role alone can still mark a local request step. Optionally group local steps by service, without fixed columns or nested groups.",
            "HTTP interaction candidates identify supported call sites, not verified service identities or observed traffic. The author chooses participants, connection labels, change status, and which source evidence supports the explanation. A cited connection remains conceptual.",
            "Prefer one concise labeled connection; author response, failure, or retry arrows only when they explain this PR. Arrow color shows change status; full status remains in accessibility text and metadata, without a visible status prefix. Use http_method for an uppercase HTTP verb pill, with a path or useful explanation in label. Pill color identifies the verb independently of arrow color. Unlabeled flow arrows are supported; do not repeat the destination title as an edge label. Edge evidence_ids add supporting source links outside the SVG.",
            "The calling agent supplies the framing, selects the evidence, and authors the explanation; rendering does not summarize the static map.",
            "Optionally assign role: logic, decision, database, external-service, or delay. Roles are agent-authored interpretations, not inferred facts. Unassigned steps use a generic code-square icon; participants use server. Group headings use package. Explicit roles override these consistent defaults. Give decision exits meaningful labels.",
            "Use edge role flow, branch, retry, or reference for reader-facing connections; kind retains static evidence provenance. Label branch outcomes and connect retries to their actual return target; rendering does not invent loops. Omit role to retain legacy evidence dash patterns.",
            "Use backticks for inline function and type references. Code spans use a bundled monospace face and are measured with their background padding. Other Markdown formatting and HTML remain literal text.",
            "Explain behavior in prose. Include a short source excerpt when its exact syntax helps connect that behavior to the PR. Prefer 1–3 source lines on selected cards; full diff presentation stays in GitHub.",
            "A node may have one excerpt: evidence_id, revision (before or after), start_line, and text. Copy text from the source query. Rendering validates the reference and line range, not literal agreement with source, and remains offline. Code blocks preserve literal text, with dedented tab-expanded display and marked soft wraps at 14px.",
            "Reference captured evidence node IDs for immutable source links in the companion Markdown. Conceptual nodes may omit evidence IDs.",
            "Relationship kinds are call, jsx-reference, contains-invocation, and conceptual. Keep unresolved invocation containment distinct from a resolved call target.",
            "Auto layout uses top-down for larger or grouped diagrams. Simple ungrouped diagrams use left-to-right only when readable cards fit the selected width. Readable candidates are compared for compact height.",
            "Use the full desktop GitHub PR content column by default (782 CSS pixels). Override --width for narrower columns; useful measured widths are 294, 350, and 526 pixels. Static images do not reflow automatically.",
            "Use the full-column explanation inline when it fits. Author a separate compact overview when needed for a narrower column or a larger story. Rendering never shrinks type or silently omits content to force a fit.",
            "Node status labels and borders reinforce color; edge status stays in arrow color and accessible descriptions. Static references do not establish runtime execution order.",
            "Publishing remains with the calling agent. Replace the companion Markdown's relative image URL with an accessible published SVG URL when posting."
        ],
        "compatibility":{"mermaid_guidance_command":"one-sheet style --format mermaid"}
    })
}

/// Retain portable Mermaid guidance for callers choosing native GitHub diagrams.
pub fn mermaid_guidance() -> Value {
    let classes = concat!(
        "classDef added stroke:#1f883d,stroke-width:2px;\n",
        "classDef removed stroke:#cf222e,stroke-width:2px,stroke-dasharray:5 3;\n",
        "classDef changed stroke:#9a6700,stroke-width:3px;\n",
        "classDef context stroke:#6e7781,stroke-width:1px;"
    );
    json!({
        "format": "github-mermaid",
        "authoring_review": authoring_review(),
        "reference_context": "Use focus reference_context to investigate receiver members and explicit callback pass/store/invocation facts. Candidates are possible source targets, not resolved calls or observed execution. Follow supporting facts and source citations; an empty or unavailable page does not establish absent behavior. Author conceptual connections only after checking the evidence, and cite declaration or syntax IDs rather than reference-context IDs.",
        "classes": classes,
        "template": format!(
            "flowchart LR\n    caller[\"Caller (context)\"]:::context\n    operation[\"Operation (changed)\"]:::changed\n    replacement[\"New behavior (added)\"]:::added\n    previous[\"Previous behavior (removed)\"]:::removed\n    caller --> operation\n    operation --> replacement\n    operation -.-> previous\n\n    {classes}\n"
        ),
        "legend": [
            {"class": "added", "label": "Added", "appearance": "Green, 2 px border; label includes added"},
            {"class": "removed", "label": "Removed", "appearance": "Red, 2 px dashed border; label includes removed"},
            {"class": "changed", "label": "Changed", "appearance": "Amber, 3 px border; label includes changed"},
            {"class": "context", "label": "Context", "appearance": "Gray, 1 px border; label includes context"}
        ],
        "edge_examples": [
            {"meaning": "Optional added relationship", "snippet": "linkStyle 1 stroke:#1f883d,stroke-width:2px;"},
            {"meaning": "Optional removed relationship", "snippet": "linkStyle 2 stroke:#cf222e,stroke-width:2px,stroke-dasharray:5 3;"}
        ],
        "recommendations": [
            "Choose the smallest conceptual diagram that explains the problem and resulting behavior; group or omit static details as needed.",
            "Wrap the diagram in a fenced mermaid block in GitHub Markdown.",
            "Keep the default GitHub theme: leave canvas backgrounds, node fills, and text colors to the renderer. Do not add theme initialization, CSS variables, or external CSS.",
            "Apply the class matching each displayed element's status. Include status words in labels or an explicit legend; color must not be the only way to distinguish meaning.",
            "Use short quoted labels and simple ASCII node identifiers. Never interpolate raw source into Mermaid. Escape quotes as #quot;, ampersands as #amp;, and angle brackets as #lt; and #gt;; replace line breaks with spaces.",
            "Edge styles are optional. linkStyle indexes follow the order of declared edges and must be adjusted for the final diagram; label relationships when their meaning is not obvious.",
            "Static relationships are evidence, not proof of runtime execution paths. Distinguish inferred explanations and conceptual relationships from observed static relationships.",
            "Use broadly supported flowchart, classDef, and linkStyle syntax. Check the final diagram in GitHub; local Mermaid rendering does not establish GitHub compatibility."
        ]
    })
}
