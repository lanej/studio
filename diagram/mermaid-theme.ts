import sage from "../resources/sage-terminal-ui.json" with { type: "json" };

const { roles } = sage;

export const mermaidBackground = roles.surface;

/** Map diagram roles to the same bundled palette as Studio's terminal surfaces. */
export const mermaidTheme = {
  theme: "base",
  themeVariables: {
    darkMode: true,
    useGradient: false,
    dropShadow: "none",
    background: roles.surface,
    primaryColor: roles["surface.raised"],
    primaryTextColor: roles["text.strong"],
    primaryBorderColor: roles.border,
    secondaryColor: roles["surface.selected"],
    secondaryTextColor: roles.text,
    secondaryBorderColor: roles.border,
    tertiaryColor: roles.surface,
    tertiaryTextColor: roles.text,
    tertiaryBorderColor: roles.border,
    textColor: roles.text,
    titleColor: roles["text.strong"],
    lineColor: roles["text.muted"],
    arrowheadColor: roles["text.muted"],
    edgeLabelBackground: roles.surface,
    clusterBkg: roles.surface,
    clusterBorder: roles.border,
    actorBkg: roles["surface.raised"],
    actorBorder: roles.border,
    actorTextColor: roles["text.strong"],
    actorLineColor: roles.border,
    signalColor: roles["text.muted"],
    signalTextColor: roles.text,
    labelBoxBkgColor: roles["surface.raised"],
    labelBoxBorderColor: roles.border,
    labelTextColor: roles.text,
    loopTextColor: roles.text,
    activationBkgColor: roles["surface.selected"],
    activationBorderColor: roles.border,
    sequenceNumberColor: roles["text.inverse"],
    noteBkgColor: roles["surface.raised"],
    noteTextColor: roles.text,
    noteBorderColor: roles.border,
  },
};
