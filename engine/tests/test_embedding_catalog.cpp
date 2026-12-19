// Embedding catalog/loader test (phase 7). Synthetic files only: the
// test generates its own .f32/.npy fixtures in a temp directory and
// never reads a real voice embedding. No models are needed.
//
// Usage: test_embedding_catalog [workdir]

#include "chelsea.h"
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

    if (failures) {
        std::cerr << "test_embedding_catalog FAILED (" << failures << "/"
                  << checks << ")\n";
        return 1;
    }
    std::cout << "test_embedding_catalog PASS (" << checks << " checks)\n";
    fs::remove_all(dir, ec);
    return 0;
}
