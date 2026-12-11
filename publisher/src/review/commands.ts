import type { CommandSpec } from "../cli/contracts.js";

const producer = "--producer-socket <path>";

export const commands: CommandSpec[] = [
  {
    path: "review request <url>",
    route: "review-request",
    capability: "review",
    description: "Request an independent review of a tracked GitHub draft pull request",
    options: [producer, "--request-id <id>", "--assessment <path>"],
  },
  {
    path: "review status <id>",
    route: "review-status",
    capability: "review",
    description: "Inspect the state of a Producer review",
    options: [producer],
  },
  {
    path: "review publish <id>",
    route: "review-publish",
    capability: "review",
    description: "Post a completed review to its GitHub pull request and return the review link",
    options: [producer],
  },
];
