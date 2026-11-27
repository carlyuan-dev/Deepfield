/** Persisted wrappers may repeat a legal 16MiB canonical manifest. These limits
 * bound JSON allocation independently of transport frames and source bodies. */
export const WORKSPACE_ARTIFACT_METADATA_BYTES = 64 * 1024 * 1024;
export const WORKSPACE_OWNER_METADATA_BYTES = 64 * 1024 * 1024;
// One canonical entries list plus its bounded owner/revision/reference wrapper.
export const WORKSPACE_REFERENCE_METADATA_BYTES = 32 * 1024 * 1024;
// Evaluation results contain both terminal and candidate artifacts plus events.
export const WORKSPACE_EVALUATION_RESULT_BYTES = 128 * 1024 * 1024;
