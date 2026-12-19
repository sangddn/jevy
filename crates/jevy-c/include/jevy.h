/*
 * jevy.h — C ABI for jevy-core, the sans-IO core of the jevy decision-flow language.
 *
 * Every jevy_*_json function takes NUL-terminated UTF-8 and returns a newly allocated,
 * NUL-terminated UTF-8 JSON string. Release it with jevy_free_string(). Functions never
 * return NULL for valid calls and never unwind into C; bad arguments come back as
 *   {"error":{"kind":"argument","message":"..."}}
 *
 * The core performs no I/O. A host runs a flow in a loop:
 *
 *   char *r = jevy_eval_start_json(source, input_json, options_json);
 *   while (step.status is "need_judgment" or "need_escalation") {
 *       response = <call your provider with step.request using your own HTTP client>;
 *       r = jevy_eval_step_json(<the "session" member of r>, response);
 *   }
 *   // step.status is "done" ({ output, trace }) or "failed" ({ error }).
 *
 * Judgment responses:  {"answers":{"q":{"type":"bool","p":0.9}}, "provider"?, "model"?, "id"?, "usage"?}
 *                      choice/score answers use {"type":"choice","probabilities":{...}}
 * Escalation response: {"content":"<model JSON text>"} or {"value": <wire JSON>}
 *                      (non-record answers travel in {"value":...}, so decoded form is {"value":{"value":...}})
 * Transport failure:   {"error":"timeout"|"network"|"http"|...|"aborted", "attempted"?: bool}
 *
 * Thread safety: all functions are reentrant; sessions are plain JSON values.
 */
#ifndef JEVY_H
#define JEVY_H

#ifdef __cplusplus
extern "C" {
#endif

/* Checks a flow. policy_json may be NULL:
 * {"requireZeroRetention"?, "maxCalls"?, "maxCostUsd"?, "pricing"?, "model"?, "escalationModel"?}
 * Returns {"ok", "diagnostics":[{code, severity, message, span}], "analysis"}. */
char *jevy_check_json(const char *source, const char *policy_json);

/* Parses a flow. Returns {"ok":true,"program":{...}} or {"ok":false,"diagnostics":[...]}. */
char *jevy_parse_json(const char *source);

/* Normalizes one raw provider answer against a question {"type","instructions","criteria"}.
 * raw_json may be NULL for an omitted answer. Returns {"answer":{...}} or {"failure":"code"}. */
char *jevy_normalize_json(const char *raw_json, const char *question_json);

/* Starts a run. options_json may be NULL:
 * {"model"?, "escalationModel"?, "provider"?, "escalationProvider"?, "sessionId"?,
 *  "includeState"?, "policy"?}
 * Returns {"session":{...}, "step":{"status", "request"|"output"+"trace"|"error"}}. */
char *jevy_eval_start_json(const char *source, const char *input_json, const char *options_json);

/* Supplies the response to the pending request. session_json is the "session" member of the
 * previous result. Returns the next {"session", "step"}. */
char *jevy_eval_step_json(const char *session_json, const char *response_json);

/* Resumes a suspended flow from a serialized checkpoint and wakeup input. options_json may be NULL.
 * Returns {"session", "step"}. */
char *jevy_eval_resume_json(const char *source, const char *checkpoint_json, const char *resume_json, const char *options_json);

/* Checks whether new_source can safely resume checkpoints persisted by old_source.
 * policy_json may be NULL. Returns {"ok", "reasons"}. */
char *jevy_is_resume_compatible_json(const char *old_source, const char *new_source, const char *policy_json);

/* Frees a string returned by any jevy_*_json function. NULL is ignored. */
void jevy_free_string(char *value);

/* Library version, e.g. "0.5.0". Static storage: do not free. */
const char *jevy_version(void);

#ifdef __cplusplus
}
#endif

#endif /* JEVY_H */
