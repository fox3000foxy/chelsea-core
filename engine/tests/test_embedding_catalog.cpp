// Embedding catalog/loader test (phase 7) + built-in catalog test
// (phase 9). Catalog fixtures are synthetic files generated in a
// temp directory; the built-in section compares the embedded bytes
// against the canonical allowlisted files in embeddings/builtins/
// (source tree, via CHELSEA_SOURCE_DIR) and the public Voracle
// catalog SHA-256 pins. No models are needed.
//
// Usage: test_embedding_catalog [workdir]

#include "chelsea.h"
#include "builtin_embeddings.hpp"
#include "embedding_catalog.hpp"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using chelsea_abi::ApiError;
using chelsea_abi::EmbeddingCatalogEntry;
using chelsea_abi::EmbeddingRegistry;
using chelsea_abi::kSpeakerEmbeddingDim;

static int failures = 0;
static int checks = 0;

static void check(bool ok, const std::string& label) {
    ++checks;
    if (!ok) {
        ++failures;
        std::cerr << "FAIL: " << label << "\n";
    }
}

static void write_f32(const fs::path& path, const std::vector<float>& values) {
    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char*>(values.data()),
              (std::streamsize)(values.size() * sizeof(float)));
}

static void write_npy(const fs::path& path, const std::vector<float>& values,
                      bool row_shape) {
    std::string header = row_shape
        ? "{'descr': '<f4', 'fortran_order': False, 'shape': (1, 256), }"
        : "{'descr': '<f4', 'fortran_order': False, 'shape': (256,), }";
    while ((header.size() + 10) % 64 != 0)
        header += ' ';
    header += '\n';
    std::ofstream out(path, std::ios::binary);
    const unsigned char prefix[10] = {0x93, 'N', 'U', 'M', 'P', 'Y', 1, 0,
                                      (unsigned char)(header.size() & 0xff),
                                      (unsigned char)((header.size() >> 8) & 0xff)};
    out.write(reinterpret_cast<const char*>(prefix), 10);
    out.write(header.data(), (std::streamsize)header.size());
    out.write(reinterpret_cast<const char*>(values.data()),
              (std::streamsize)(values.size() * sizeof(float)));
}

template<typename F>
static bool throws_invalid(F&& fn, std::string* message = nullptr) {
    try {
        fn();
    } catch (const ApiError& e) {
        if (message)
            *message = e.message;
        return e.code == CHELSEA_ERR_INVALID_ARGUMENT;
    } catch (...) {
        return false;
    }
    return false;
}

int main(int argc, char** argv) {
    fs::path dir = argc > 1
        ? fs::path(argv[1])
        : fs::temp_directory_path() / "chelsea-embedding-catalog-test";
    std::error_code ec;
    fs::remove_all(dir, ec);
    fs::create_directories(dir);

    // SHA-256 known vectors (FIPS 180-4 examples).
    const unsigned char* abc = reinterpret_cast<const unsigned char*>("abc");
    check(chelsea_abi::sha256_hex(abc, 3) ==
              "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
          "sha256(abc)");
    check(chelsea_abi::sha256_hex(abc, 0) ==
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          "sha256(empty)");

    std::vector<float> values(kSpeakerEmbeddingDim);
    for (size_t i = 0; i < values.size(); ++i)
        values[i] = float(i) * 0.001f - 0.128f;

    fs::path f32 = dir / "synthetic.f32";
    write_f32(f32, values);
    fs::path npy = dir / "synthetic.npy";
    write_npy(npy, values, false);
    fs::path npy_row = dir / "synthetic_row.npy";
    write_npy(npy_row, values, true);

    auto loaded = chelsea_abi::load_embedding_file(f32.string(), kSpeakerEmbeddingDim);
    check(loaded.size() == kSpeakerEmbeddingDim, "f32 load dim");
    size_t first_bad = SIZE_MAX;
    for (size_t i = 0; i < loaded.size(); ++i)
        if (loaded[i] != values[i]) { first_bad = i; break; }
    check(first_bad == SIZE_MAX, "f32 load values exact");

    auto info = chelsea_abi::inspect_embedding_file(f32.string(), kSpeakerEmbeddingDim);
    check(info.dim == kSpeakerEmbeddingDim && info.bytes == 1024 &&
              info.sha256.size() == 64,
          "f32 inspect dim/bytes/sha shape");

    check(chelsea_abi::load_embedding_file(npy.string(), kSpeakerEmbeddingDim) == values,
          "npy (256,) load exact");
    check(chelsea_abi::load_embedding_file(npy_row.string(), kSpeakerEmbeddingDim) == values,
          "npy (1,256) load exact");

    // Rejections: non-finite, wrong dim, bad extension.
    std::vector<float> with_nan = values;
    with_nan[7] = std::nan("");
    fs::path nan_file = dir / "nan.f32";
    write_f32(nan_file, with_nan);
    check(throws_invalid([&] {
              chelsea_abi::load_embedding_file(nan_file.string(), kSpeakerEmbeddingDim);
          }),
          "NaN file rejected");
    std::vector<float> short_values(kSpeakerEmbeddingDim - 1, 0.0f);
    fs::path short_file = dir / "short.f32";
    write_f32(short_file, short_values);
    check(throws_invalid([&] {
              chelsea_abi::load_embedding_file(short_file.string(), kSpeakerEmbeddingDim);
          }),
          "wrong-dim file rejected");
    fs::path bin_file = dir / "synthetic.bin";
    write_f32(bin_file, values);
    check(throws_invalid([&] {
              chelsea_abi::load_embedding_file(bin_file.string(), kSpeakerEmbeddingDim);
          }),
          ".bin extension rejected");

    // Registry integration.
    EmbeddingRegistry registry{kSpeakerEmbeddingDim};
    EmbeddingCatalogEntry entry;
    entry.id = "synthetic";
    entry.file = f32.string();
    entry.sha256 = info.sha256;
    entry.license = "synthetic test fixture (generated by this test)";
    chelsea_abi::register_embedding_file(registry, entry, false);
    check(registry.exists("synthetic"), "registered synthetic exists");
    check(registry.get("synthetic") == values, "registered values exact");
    {
        bool duplicate_rejected = false;
        try {
            chelsea_abi::register_embedding_file(registry, entry, false);
        } catch (const ApiError& e) {
            duplicate_rejected = e.code == CHELSEA_ERR_ALREADY_EXISTS;
        }
        check(duplicate_rejected, "duplicate registration rejected (ALREADY_EXISTS)");
    }

    EmbeddingCatalogEntry bad_sha = entry;
    bad_sha.id = "other";
    bad_sha.sha256.assign(64, '0');
    std::string msg;
    check(throws_invalid([&] {
              chelsea_abi::register_embedding_file(registry, bad_sha, false);
          }, &msg) &&
              msg.find("sha256 mismatch") != std::string::npos,
          "sha256 pin mismatch rejected");
    check(!registry.exists("other"), "failed registration leaves no entry");

    EmbeddingCatalogEntry beatrice = entry;
    beatrice.id = "beatrice-voice";
    beatrice.engine = "beatrice";
    check(throws_invalid([&] {
              chelsea_abi::validate_catalog_entry(beatrice, kSpeakerEmbeddingDim);
          }),
          "beatrice engine rejected");

    EmbeddingCatalogEntry traversal = entry;
    traversal.id = "../evil";
    check(throws_invalid([&] {
              chelsea_abi::validate_catalog_entry(traversal, kSpeakerEmbeddingDim);
          }),
          "traversal id rejected");

    // C ABI file entry points (handle-independent probe + inspect).
    size_t dim_required = 0;
    int rc = chelsea_embedding_load_file(f32.string().c_str(), nullptr, 0, &dim_required);
    check(rc == CHELSEA_OK && dim_required == kSpeakerEmbeddingDim,
          "C ABI load probe");
    float buffer[kSpeakerEmbeddingDim];
    rc = chelsea_embedding_load_file(f32.string().c_str(), buffer,
                                     kSpeakerEmbeddingDim, &dim_required);
    check(rc == CHELSEA_OK &&
              std::memcmp(buffer, values.data(), sizeof(buffer)) == 0,
          "C ABI load exact");
    char sha[65];
    size_t dim = 0, bytes = 0;
    rc = chelsea_embedding_inspect_file(f32.string().c_str(), sha, sizeof(sha),
                                        &dim, &bytes);
    check(rc == CHELSEA_OK && dim == kSpeakerEmbeddingDim && bytes == 1024 &&
              sha == info.sha256,
          "C ABI inspect exact");

    // --- Built-in catalog (phase 9): exactly the seven allowlisted
    // MeanVC2 embeddings pinned by the public Voracle catalog.
    {
        struct Expected { const char* id; const char* sha256; };
        const Expected expected[] = {
            {"skye", "3542dfa239d636b47fab72588c73f705007eb4b556d9a2ff58b7508440b9e4ad"},
            {"sebastien", "6ae6f8c21c9426bf9c407017e7e2345d3789b4e1d67add40dda0522512b0f044"},
            {"axel", "be09c53c489fd6ee6bfe0cfb8c5b6e6b23459110dd52a2b389343eeb791c7014"},
            {"harper", "59ab78fd0bfe2e1f7e93cd569bb426739b9c4ea3c796df6ae856d046fd555ec4"},
            {"quinn", "93f90df4aebaa9390e728a5c51c2d4b89b5cc3c0e954780e4a1f7a7aa75b7050"},
            {"justus", "74a70c9539b2a199339bcb2e0cbc8b9f0547ef46985fe62acfc3ee3ad3f8d466"},
            {"solara", "c4cb9f792f600f9176f079e4acad44fce7eba629f29997f2802075c0a9fac3b5"},
        };
        constexpr size_t kExpectedCount = sizeof(expected) / sizeof(expected[0]);
        auto catalog = chelsea_abi::builtin_embedding_catalog();
        check(catalog.size() == kExpectedCount, "builtin count == 7");
        check(chelsea_builtin_embedding_count() == kExpectedCount,
              "C ABI builtin count == 7");

        EmbeddingRegistry builtins{kSpeakerEmbeddingDim};
        for (size_t i = 0; i < kExpectedCount; ++i) {
            const std::string tag = std::string("builtin ") + expected[i].id;
            check(catalog[i].id == expected[i].id, tag + ": catalog order/id");
            check(catalog[i].sha256 == expected[i].sha256, tag + ": catalog sha pin");
            check(catalog[i].dim == kSpeakerEmbeddingDim && catalog[i].bytes == 1024,
                  tag + ": catalog dim/bytes");

            // C ABI id (two-call), info, load (probe + values).
            char idbuf[64];
            size_t id_req = 0;
            check(chelsea_builtin_embedding_id(i, nullptr, 0, &id_req) == CHELSEA_OK &&
                      id_req == std::string(expected[i].id).size() + 1,
                  tag + ": C ABI id probe size");
            check(chelsea_builtin_embedding_id(i, idbuf, sizeof(idbuf), &id_req) == CHELSEA_OK &&
                      std::string(idbuf) == expected[i].id,
                  tag + ": C ABI id exact");
            char sha[65];
            size_t dim = 0, bytes = 0;
            check(chelsea_builtin_embedding_info(expected[i].id, sha, sizeof(sha), &dim, &bytes) == CHELSEA_OK &&
                      dim == kSpeakerEmbeddingDim && bytes == 1024 &&
                      std::string(sha) == expected[i].sha256,
                  tag + ": C ABI info exact");
            size_t dim_required = 0;
            check(chelsea_builtin_embedding_load(expected[i].id, nullptr, 0, &dim_required) == CHELSEA_OK &&
                      dim_required == kSpeakerEmbeddingDim,
                  tag + ": C ABI load probe");
            float values[kSpeakerEmbeddingDim];
            check(chelsea_builtin_embedding_load(expected[i].id, values,
                                                 kSpeakerEmbeddingDim, &dim_required) == CHELSEA_OK,
                  tag + ": C ABI load");
#ifdef CHELSEA_SOURCE_DIR
            // Embedded bytes must be bit-identical to the canonical file.
            // CHELSEA_SOURCE_DIR is the engine/ source dir; builtins
            // live at the repository root.
            fs::path canonical = fs::path(CHELSEA_SOURCE_DIR) / ".." / "embeddings" / "builtins" /
                                 (std::string(expected[i].id) + ".f32");
            auto from_file = chelsea_abi::load_embedding_file(
                canonical.string(), kSpeakerEmbeddingDim);
            check(std::memcmp(values, from_file.data(), sizeof(values)) == 0,
                  tag + ": embedded == canonical file");
            auto info_file = chelsea_abi::inspect_embedding_file(
                canonical.string(), kSpeakerEmbeddingDim);
            check(info_file.sha256 == expected[i].sha256,
                  tag + ": canonical file sha == pin");
#endif
            // Registry integration.
            chelsea_abi::register_builtin_embedding(builtins, expected[i].id, false);
            check(builtins.exists(expected[i].id), tag + ": registered");
            check(builtins.get(expected[i].id) ==
                      std::vector<float>(values, values + kSpeakerEmbeddingDim),
                  tag + ": registered values exact");
        }
        check(chelsea_builtin_embedding_id(kExpectedCount, nullptr, 0, nullptr) ==
                  CHELSEA_ERR_INVALID_ARGUMENT,
              "builtin id index out of range rejected");
        check(chelsea_builtin_embedding_info("no-such-voice", sha, sizeof(sha),
                                             &dim, &bytes) == CHELSEA_ERR_NOT_FOUND,
              "builtin info unknown id NOT_FOUND");
        check(chelsea_builtin_embedding_load("no-such-voice", nullptr, 0, nullptr) ==
                  CHELSEA_ERR_NOT_FOUND,
              "builtin load unknown id NOT_FOUND");
        check(chelsea_embedding_register_builtin(nullptr, "skye", 0) ==
                  CHELSEA_ERR_INVALID_ARGUMENT,
              "builtin register null handle rejected");
        bool dup_rejected = false;
        try {
            chelsea_abi::register_builtin_embedding(builtins, "skye", false);
        } catch (const ApiError& e) {
            dup_rejected = e.code == CHELSEA_ERR_ALREADY_EXISTS;
        }
        check(dup_rejected, "builtin duplicate rejected (ALREADY_EXISTS)");
        bool unknown_rejected = false;
        try {
            chelsea_abi::register_builtin_embedding(builtins, "fortune", false);
        } catch (const ApiError& e) {
            unknown_rejected = e.code == CHELSEA_ERR_NOT_FOUND;
        }
        check(unknown_rejected && !builtins.exists("fortune"),
              "builtin unknown/excluded id NOT_FOUND, nothing registered");
    }

    if (failures) {
        std::cerr << "test_embedding_catalog FAILED (" << failures << "/"
                  << checks << ")\n";
        return 1;
    }
    std::cout << "test_embedding_catalog PASS (" << checks << " checks)\n";
    fs::remove_all(dir, ec);
    return 0;
}
