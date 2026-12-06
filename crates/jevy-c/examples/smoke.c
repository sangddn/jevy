/* Smoke test for the C ABI. Build from the repository root:
 *   cargo build -p jevy-c --release
 *   clang crates/jevy-c/examples/smoke.c -Icrates/jevy-c/include target/release/libjevy.a -o /tmp/jevy-smoke && /tmp/jevy-smoke
 */
#include <stdio.h>
#include <string.h>
#include "jevy.h"

int main(void) {
    const char *source =
        "flow Demo 1.0.0 {}\n"
        "input { text: string }\n"
        "output { urgent: boolean }\n"
        "start -> read\n"
        "judge read {\n"
        "  state: [input.text]\n"
        "  urgent: bool { ask: \"Is this urgent?\" }\n"
        "  on error -> return { urgent: true }\n"
        "  route { when urgent -> return { urgent: true } else -> return { urgent: false } }\n"
        "}\n";
    char *checked = jevy_check_json(source, NULL);
    printf("jevy %s\ncheck: %s\n", jevy_version(), checked);
    int ok = strstr(checked, "\"ok\":true") != NULL;
    jevy_free_string(checked);

    char *started = jevy_eval_start_json(source, "{\"text\":\"The server is on fire\"}", NULL);
    ok = ok && strstr(started, "\"need_judgment\"") != NULL;
    /* A real host would parse JSON; this smoke test slices out the session member. */
    char *session = strstr(started, "{\"source\"");
    char *end = strstr(started, ",\"step\":");
    if (!session || !end) return 1;
    *end = '\0';
    char *done = jevy_eval_step_json(session, "{\"answers\":{\"urgent\":{\"type\":\"bool\",\"p\":0.97}}}");
    printf("step: %.120s...\n", done);
    ok = ok && strstr(done, "\"output\":{\"urgent\":true}") != NULL;
    jevy_free_string(started);
    jevy_free_string(done);
    puts(ok ? "PASS" : "FAIL");
    return ok ? 0 : 1;
}
