/* Chelsea C ABI registry + validation test.
 *
 * Exercises: version/dim queries, invalid create arguments, the embedding
 * registry lifecycle (register/exists/count/list/get/selected/select/
 * remove) including duplicate, wrong-dimension, non-finite and
 * remove-selected rejections, direct-target selection clearing, and a
 * short real-model processing run with a deterministic synthetic frame.
 * The same scenario is mirrored by the Python/Node/JNI parity tests.
 *
 * Usage: test_registry <models-dir>
 * Prints "PASS <total-samples>" on success; exits non-zero on failure.
 */
#include "chelsea.h"
#include "chelsea_audio.h"

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures = 0;

#define CHECK(cond, what)                                     \
    do {                                                      \
        if (!(cond)) {                                        \
            fprintf(stderr, "FAIL: %s (line %d)\n", what, __LINE__); \
            failures++;                                       \
        }                                                     \
    } while (0)

/* Shared deterministic frame (mirrored in Python/Node/JNI tests). */
static void make_frame(float* x, size_t n, uint32_t seed) {
    uint32_t s = seed;
    for (size_t i = 0; i < n; ++i) {
        s = (s * 1103515245u + 12345u) & 0x7fffffffu;
        x[i] = ((float)((double)s / 1073741824.0 - 1.0) * 0.1f);
    }
}

static void make_synthetic(float* v, size_t dim) {
    memset(v, 0, dim * sizeof(float));
    if (dim)
        v[0] = 1.0f;
}

static int list_names(chelsea_audio_handle* h, char* buf, size_t cap, size_t* req) {
    return chelsea_audio_embedding_list(h, buf, cap, req);
}

int main(int argc, char** argv) {
    if (argc != 2) {
        fprintf(stderr, "Usage: %s <models-dir>\n", argv[0]);
        return 2;
    }
    const char* models = argv[1];

    /* Version / dimension queries. */
    CHECK(chelsea_version() != NULL, "version string");
    uint32_t abi = chelsea_abi_version();
    CHECK((abi >> 16) == CHELSEA_ABI_VERSION_MAJOR, "abi major");
    size_t dim = chelsea_embedding_dim();
    CHECK(dim == 256, "embedding dim is 256 for the current model pack");

    float* emb = malloc(dim * sizeof(float));
    float* emb2 = malloc(dim * sizeof(float));
    float frame[960];
    make_synthetic(emb, dim);
    make_frame(frame, 960, 12345);

    /* Invalid create arguments must fail cleanly (NULL handle). */
    CHECK(chelsea_audio_create(NULL, emb) == NULL, "audio create NULL models");
    CHECK(chelsea_audio_create(models, NULL) == NULL, "audio create NULL target");
    emb2[0] = 1.0f;
    for (size_t i = 0; i < dim; ++i)
        emb2[i] = emb[i];
    emb2[5] = NAN;
    CHECK(chelsea_audio_create(models, emb2) == NULL, "audio create NaN target");
    emb2[5] = INFINITY;
    CHECK(chelsea_audio_create(models, emb2) == NULL, "audio create Inf target");

    chelsea_audio_handle* h = chelsea_audio_create(models, emb);
    CHECK(h != NULL, "audio create");
    if (!h)
        return 1;

    /* Registry: happy path. */
    CHECK(chelsea_audio_embedding_count(h) == 0, "count starts at 0");
    CHECK(chelsea_audio_embedding_register(h, "alt", emb, dim, 0) == CHELSEA_OK,
          "register alt");
    CHECK(chelsea_audio_embedding_exists(h, "alt") == 1, "exists alt");
    CHECK(chelsea_audio_embedding_count(h) == 1, "count 1");

    size_t req = 0;
    CHECK(list_names(h, NULL, 0, &req) == CHELSEA_OK, "list size query");
    CHECK(req == strlen("alt") + 1, "list required size includes NUL");
    char small[2];
    size_t req2 = 0;
    CHECK(list_names(h, small, sizeof(small), &req2) == CHELSEA_ERR_INVALID_ARGUMENT,
          "list small buffer rejected");
    CHECK(req2 == req, "list small buffer reports required size");
    char buf[512];
    size_t req3 = 0;
    CHECK(list_names(h, buf, sizeof(buf), &req3) == CHELSEA_OK, "list fetch");
    CHECK(strcmp(buf, "alt") == 0, "list content is alt");

    float* got = malloc(dim * sizeof(float));
    CHECK(chelsea_audio_embedding_get(h, "alt", got, dim) == CHELSEA_OK, "get alt");
    CHECK(got[0] == 1.0f && got[1] == 0.0f, "get alt values match");
    CHECK(chelsea_audio_embedding_get(h, "missing", got, dim) == CHELSEA_ERR_NOT_FOUND,
          "get unknown rejected");
    CHECK(chelsea_audio_embedding_get(h, "alt", got, dim - 1) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "get wrong dim rejected");

    /* Registry: invalid registrations. */
    CHECK(chelsea_audio_embedding_register(h, "bad", emb, dim - 1, 0) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "register wrong dim rejected");
    make_synthetic(emb2, dim);
    emb2[3] = NAN;
    CHECK(chelsea_audio_embedding_register(h, "bad2", emb2, dim, 0) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "register NaN rejected");
    CHECK(chelsea_audio_embedding_register(h, "", emb, dim, 0) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "register empty name rejected");
    CHECK(chelsea_audio_embedding_register(h, NULL, emb, dim, 0) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "register NULL name rejected");
    CHECK(chelsea_audio_embedding_register(h, "alt", emb, dim, 0) ==
              CHELSEA_ERR_ALREADY_EXISTS,
          "duplicate without overwrite rejected");
    CHECK(chelsea_audio_embedding_register(h, "alt", emb, dim, 1) == CHELSEA_OK,
          "duplicate with overwrite ok");

    /* Select / selected / remove-selected guard. */
    CHECK(chelsea_audio_embedding_selected(h, buf, sizeof(buf), &req3) == CHELSEA_OK,
          "selected query");
    CHECK(buf[0] == '\0', "selected empty before select");
    CHECK(chelsea_audio_embedding_select(h, "alt") == CHELSEA_OK, "select alt");
    CHECK(chelsea_audio_embedding_selected(h, buf, sizeof(buf), &req3) == CHELSEA_OK,
          "selected fetch");
    CHECK(strcmp(buf, "alt") == 0, "selected is alt");
    CHECK(chelsea_audio_embedding_remove(h, "alt") == CHELSEA_ERR_INVALID_STATE,
          "remove selected rejected");

    /* Direct target clears the selection; removal then succeeds. */
    CHECK(chelsea_audio_target(h, emb) == CHELSEA_OK, "direct target");
    CHECK(chelsea_audio_embedding_selected(h, buf, sizeof(buf), &req3) == CHELSEA_OK,
          "selected after direct");
    CHECK(buf[0] == '\0', "selection cleared by direct target");
    CHECK(chelsea_audio_embedding_remove(h, "alt") == CHELSEA_OK, "remove alt");
    CHECK(chelsea_audio_embedding_exists(h, "alt") == 0, "alt gone");
    CHECK(chelsea_audio_embedding_remove(h, "alt") == CHELSEA_ERR_NOT_FOUND,
          "remove unknown rejected");
    CHECK(chelsea_audio_embedding_count(h) == 0, "count back to 0");

    /* Configure validation. */
    CHECK(chelsea_audio_configure(h, 0, 8, 4, 0.0, 1, 1, 1, 1.0f, 1.0f) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "steps=0 rejected");
    CHECK(chelsea_audio_configure(h, 2, 8, 4, NAN, 1, 1, 1, 1.0f, 1.0f) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "NaN pitch rejected");

    /* Processing: 50 frames, finish, second finish empty, process-after-
     * finish rejected, reset re-enables processing. */
    const float* y = NULL;
    size_t n = 0, total = 0;
    for (int i = 0; i < 50; ++i) {
        int rc = chelsea_audio_process(h, frame, 960, &y, &n);
        CHECK(rc == CHELSEA_OK, "process frame");
        for (size_t j = 0; j < n; ++j)
            CHECK(isfinite(y[j]), "finite output");
        total += n;
    }
    CHECK(chelsea_audio_finish(h, &y, &n) == CHELSEA_OK && n > 0, "finish drains");
    total += n;
    CHECK(chelsea_audio_finish(h, &y, &n) == CHELSEA_OK && n == 0,
          "second finish empty");
    CHECK(chelsea_audio_process(h, frame, 960, &y, &n) != CHELSEA_OK,
          "process after finish rejected");
    CHECK(chelsea_audio_reset(h) == CHELSEA_OK, "reset after finish");
    CHECK(chelsea_audio_process(h, frame, 960, &y, &n) == CHELSEA_OK,
          "process after reset");
    chelsea_audio_destroy(h);

    /* Low-level handle: version/dim + registry basics + NaN rejection. */
    chelsea_handle* lh = chelsea_create(models, emb, 1, 2);
    CHECK(lh != NULL, "low-level create");
    if (!lh) {
        free(emb); free(emb2); free(got);
        return 1;
    }
    CHECK(chelsea_embedding_register(lh, "alt", emb, dim, 0) == CHELSEA_OK,
          "low-level register");
    CHECK(chelsea_embedding_select(lh, "alt") == CHELSEA_OK, "low-level select");
    char sbuf[64];
    size_t sreq = 0;
    CHECK(chelsea_embedding_selected(lh, sbuf, sizeof(sbuf), &sreq) == CHELSEA_OK &&
              strcmp(sbuf, "alt") == 0,
          "low-level selected");
    CHECK(chelsea_embedding_remove(lh, "alt") == CHELSEA_ERR_INVALID_STATE,
          "low-level remove-selected rejected");
    CHECK(chelsea_set_target(lh, emb) == CHELSEA_OK, "low-level direct target");
    CHECK(chelsea_embedding_remove(lh, "alt") == CHELSEA_OK, "low-level remove");

    float bad[4] = {0.0f, NAN, 0.0f, 0.0f};
    (void)bad;
    const float* ly = NULL;
    size_t ln = 0;
    float short_in[8] = {0};
    short_in[3] = NAN;
    CHECK(chelsea_process(lh, short_in, 8, &ly, &ln) ==
              CHELSEA_ERR_INVALID_ARGUMENT,
          "low-level NaN input rejected");
    CHECK(chelsea_process(lh, frame, 960, &ly, &ln) == CHELSEA_OK,
          "low-level process");
    chelsea_destroy(lh);

    free(emb);
    free(emb2);
    free(got);

    if (failures) {
        fprintf(stderr, "%d check(s) failed\n", failures);
        return 1;
    }
    printf("PASS %zu\n", total);
    return 0;
}
