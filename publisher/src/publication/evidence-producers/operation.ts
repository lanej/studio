import { PublicationError } from "../contract.js";
import { evidenceJSON, readEvidenceFile } from "./files.js";
import { parseEvidenceManifest, renderEvidenceManifest, type EvidenceContext } from "./manifest.js";
import { viewruleProducer } from "./viewrule.js";

export function evidenceTables(
  context: EvidenceContext,
  source: {
    manifest?: string | undefined;
    producer?: string | undefined;
    input?: string | undefined;
  },
) {
  const { manifest, producer, input } = source;
  if (manifest !== undefined && producer === undefined && input === undefined) {
    const value = evidenceJSON(
      readEvidenceFile(manifest, 128 * 1024, "producer manifest"),
      "producer manifest",
    );
    return renderEvidenceManifest(context, parseEvidenceManifest(value));
  }

  if (manifest === undefined && producer === "viewrule" && input !== undefined) {
    return renderEvidenceManifest(
      context,
      parseEvidenceManifest(viewruleProducer.produce(context, input)),
    );
  }

  throw new PublicationError(
    "evidence_source",
    "Pass --manifest FILE or --producer viewrule --producer-input FILE (not both).",
  );
}
