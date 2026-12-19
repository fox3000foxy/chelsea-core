#include "embedding_catalog.hpp"

#include <cctype>
#include <cstdint>
#include <cstring>
#include <fstream>

namespace chelsea_abi {
namespace {

// --- SHA-256 (FIPS 180-4), compact single-shot implementation --------

inline uint32_t rotr(uint32_t x, int n) { return (x >> n) | (x << (32 - n)); }

const uint32_t kShaK[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu,
    0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u, 0xd807aa98u, 0x12835b01u,
    0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u,
    0xc19bf174u, 0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
    0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau, 0x983e5152u,
    0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u,
    0x06ca6351u, 0x14292967u, 0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu,
    0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u,
    0xd6990624u, 0xf40e3585u, 0x106aa070u, 0x19a4c116u, 0x1e376c08u,
    0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu,
    0x682e6ff3u, 0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
    0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

} // namespace

std::string sha256_hex(const unsigned char* data, std::size_t len) {
    uint32_t h[8] = {0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
                     0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u};
    auto block = [&](const unsigned char* p) {
        uint32_t w[64];
        for (int i = 0; i < 16; ++i)
            w[i] = (uint32_t(p[4 * i]) << 24) | (uint32_t(p[4 * i + 1]) << 16) |
                   (uint32_t(p[4 * i + 2]) << 8) | uint32_t(p[4 * i + 3]);
        for (int i = 16; i < 64; ++i) {
            uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
            uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3];
        uint32_t e = h[4], f = h[5], g = h[6], hh = h[7];
        for (int i = 0; i < 64; ++i) {
            uint32_t s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            uint32_t ch = (e & f) ^ (~e & g);
            uint32_t t1 = hh + s1 + ch + kShaK[i] + w[i];
            uint32_t s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t t2 = s0 + maj;
            hh = g; g = f; f = e; e = d + t1;
            d = c; c = b; b = a; a = t1 + t2;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d;
        h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    };
    std::size_t off = 0;
    while (len - off >= 64) {
        block(data + off);
        off += 64;
    }
    unsigned char tail[128];
    std::size_t rem = len - off;
    if (rem)
        std::memcpy(tail, data + off, rem);
    tail[rem++] = 0x80;
    std::size_t tail_len = rem <= 56 ? 64 : 128;
    std::memset(tail + rem, 0, tail_len - rem);
    uint64_t bits = uint64_t(len) * 8;
    for (int i = 0; i < 8; ++i)
        tail[tail_len - 1 - i] = static_cast<unsigned char>((bits >> (8 * i)) & 0xff);
    block(tail);
    if (tail_len == 128)
        block(tail + 64);
    static const char* hex = "0123456789abcdef";
    std::string out;
    out.reserve(64);
    for (uint32_t word : h)
        for (int i = 7; i >= 0; --i)
            out += hex[(word >> (4 * i)) & 0xf];
    return out;
}

namespace {

std::vector<unsigned char> read_bounded(const std::string& path) {
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    if (!in)
        fail(
            CHELSEA_ERR_INVALID_ARGUMENT,
            "Cannot open embedding file: " + path);
    std::streampos end = in.tellg();
    if (end < 0)
        fail(CHELSEA_ERR_INTERNAL, "Cannot stat embedding file: " + path);
    if (static_cast<size_t>(end) > kMaxEmbeddingFileBytes)
        fail(
            CHELSEA_ERR_INVALID_ARGUMENT,
            "Embedding file too large (" + std::to_string((size_t)end) +
                " bytes, max " + std::to_string(kMaxEmbeddingFileBytes) +
                "): " + path);
    std::vector<unsigned char> bytes((size_t)end);
    in.seekg(0);
    if (!bytes.empty() &&
        !in.read(reinterpret_cast<char*>(bytes.data()), (std::streamsize)bytes.size()))
        fail(CHELSEA_ERR_INTERNAL, "Cannot read embedding file: " + path);
    return bytes;
}

bool ends_with(const std::string& s, const char* suffix) {
    std::size_t n = std::strlen(suffix);
    return s.size() >= n && s.compare(s.size() - n, n, suffix) == 0;
}

float read_le_f32(const unsigned char* p) {
    uint32_t u = uint32_t(p[0]) | (uint32_t(p[1]) << 8) |
                 (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
    float f;
    std::memcpy(&f, &u, sizeof(f));
    return f;
}

// Restricted .npy reader: descr '<f4', fortran_order False, shape
// (dim,) or (1, dim). Returns the float values (dim checked by caller
// against expected via the product match below).
std::vector<float> parse_npy(const std::vector<unsigned char>& bytes,
                             const std::string& path) {
    auto bad = [&](const std::string& why) -> std::vector<float> {
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Invalid embedding .npy file " + path + ": " + why);
        return {};
    };
    if (bytes.size() < 10 || bytes[0] != 0x93 ||
        std::memcmp(bytes.data() + 1, "NUMPY", 5) != 0)
        return bad("missing .npy magic");
    unsigned major = bytes[6];
    std::size_t header_off = 0;
    std::size_t header_len = 0;
    if (major == 1) {
        header_len = uint32_t(bytes[8]) | (uint32_t(bytes[9]) << 8);
        header_off = 10;
    } else if (major == 2 || major == 3) {
        if (bytes.size() < 12)
            return bad("truncated header");
        header_len = uint32_t(bytes[8]) | (uint32_t(bytes[9]) << 8) |
                     (uint32_t(bytes[10]) << 16) | (uint32_t(bytes[11]) << 24);
        header_off = 12;
    } else {
        return bad("unsupported .npy version " + std::to_string(major));
    }
    if (header_off + header_len > bytes.size())
        return bad("header extends past end of file");
    std::string header(reinterpret_cast<const char*>(bytes.data() + header_off),
                       header_len);
    if (header.find("<f4") == std::string::npos ||
        header.find("float32") != std::string::npos)
        return bad("descr must be little-endian float32 ('<f4')");
    std::size_t fa = header.find("fortran_order");
    if (fa != std::string::npos) {
        std::size_t colon = header.find(':', fa);
        std::size_t tv = colon == std::string::npos ? fa : colon;
        if (header.find("True", tv) < header.find_first_of(",}", tv) &&
            header.find("True", tv) != std::string::npos)
            return bad("fortran_order arrays are not supported");
    }
    std::size_t sa = header.find("shape");
    if (sa == std::string::npos)
        return bad("missing shape");
    std::size_t open = header.find('(', sa);
    std::size_t close = open == std::string::npos ? open : header.find(')', open);
    if (open == std::string::npos || close == std::string::npos)
        return bad("malformed shape");
    std::vector<size_t> shape;
    std::string inside = header.substr(open + 1, close - open - 1);
    std::size_t i = 0;
    while (i < inside.size()) {
        while (i < inside.size() &&
               (inside[i] == ' ' || inside[i] == '\t' || inside[i] == ','))
            ++i;
        if (i >= inside.size())
            break;
        if (!std::isdigit((unsigned char)inside[i]))
            return bad("malformed shape entry");
        size_t v = 0;
        while (i < inside.size() && std::isdigit((unsigned char)inside[i])) {
            v = v * 10 + size_t(inside[i] - '0');
            ++i;
        }
        shape.push_back(v);
    }
    if (!(shape.size() == 1 || (shape.size() == 2 && shape[0] == 1)))
        return bad("shape must be (dim,) or (1, dim)");
    std::size_t total = shape.back();
    std::size_t data_off = header_off + header_len;
    if (bytes.size() - data_off != total * 4)
        return bad("data size does not match shape (expected " +
                   std::to_string(total * 4) + " bytes, got " +
                   std::to_string(bytes.size() - data_off) + ")");
    std::vector<float> values(total);
    for (std::size_t k = 0; k < total; ++k)
        values[k] = read_le_f32(bytes.data() + data_off + 4 * k);
    return values;
}

std::vector<float> parse_raw_f32(const std::vector<unsigned char>& bytes,
                                 const std::string& path) {
    if (bytes.size() % 4 != 0)
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Invalid embedding .f32 file " + path +
                 ": size is not a multiple of 4 bytes");
    std::vector<float> values(bytes.size() / 4);
    for (std::size_t k = 0; k < values.size(); ++k)
        values[k] = read_le_f32(bytes.data() + 4 * k);
    return values;
}

struct LoadedFile {
    std::vector<float> values;
    EmbeddingFileInfo info;
};

LoadedFile load_and_inspect(const std::string& path, std::size_t expected_dim) {
    if (path.empty())
        fail(CHELSEA_ERR_INVALID_ARGUMENT, "Embedding file path must be non-empty");
    auto bytes = read_bounded(path);
    LoadedFile loaded;
    loaded.info.bytes = bytes.size();
    loaded.info.sha256 = sha256_hex(bytes.data(), bytes.size());
    if (ends_with(path, ".npy"))
        loaded.values = parse_npy(bytes, path);
    else if (ends_with(path, ".f32"))
        loaded.values = parse_raw_f32(bytes, path);
    else
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Unsupported embedding file extension (expected .f32 or .npy): " + path);
    loaded.info.dim = loaded.values.size();
    validate_values(loaded.values.data(), loaded.values.size(), expected_dim,
                    "Embedding file");
    return loaded;
}

bool valid_id_char(char c, bool first) {
    if (c >= 'a' && c <= 'z')
        return true;
    if (c >= '0' && c <= '9')
        return true;
    if (first)
        return false;
    return c == '.' || c == '_' || c == '-';
}

bool is_lower_hex_sha(const std::string& s) {
    if (s.size() != 64)
        return false;
    for (char c : s)
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
            return false;
    return true;
}

} // namespace

void validate_catalog_entry(const EmbeddingCatalogEntry& entry, std::size_t expected_dim) {
    const std::string& id = entry.id;
    if (id.empty() || id.size() > 64 || !valid_id_char(id[0], true) ||
        id.find("..") != std::string::npos)
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Invalid catalog embedding id (expected [a-z0-9][a-z0-9._-]{0,63}, no '..'): '" +
                 id + "'");
    for (char c : id)
        if (!valid_id_char(c, false))
            fail(CHELSEA_ERR_INVALID_ARGUMENT,
                 "Invalid catalog embedding id character in '" + id + "'");
    if (entry.engine != "meanvc2")
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Unsupported embedding engine '" + entry.engine +
                 "' for catalog entry '" + id +
                 "': Chelsea MeanVC2 catalogs require engine \"meanvc2\" "
                 "(Beatrice/Flamingo weights use a different embedding space)");
    if (entry.dim != expected_dim)
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Catalog entry '" + id + "' dimension mismatch: got " +
                 std::to_string(entry.dim) + ", expected " +
                 std::to_string(expected_dim));
    if (!entry.sha256.empty() && !is_lower_hex_sha(entry.sha256))
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Catalog entry '" + id +
                 "' sha256 must be empty or 64 lowercase hex characters");
    if (entry.file.empty())
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Catalog entry '" + id + "' file must be non-empty");
    for (const std::string* field : {&entry.license, &entry.source}) {
        if (field->size() > 512)
            fail(CHELSEA_ERR_INVALID_ARGUMENT,
                 "Catalog entry '" + id + "' license/source exceeds 512 characters");
        for (unsigned char c : *field)
            if (c < 0x20 || c == 0x7f)
                fail(CHELSEA_ERR_INVALID_ARGUMENT,
                     "Catalog entry '" + id + "' license/source contains control characters");
    }
}

std::vector<float> load_embedding_file(const std::string& path, std::size_t expected_dim) {
    return load_and_inspect(path, expected_dim).values;
}

EmbeddingFileInfo inspect_embedding_file(const std::string& path, std::size_t expected_dim) {
    return load_and_inspect(path, expected_dim).info;
}

void register_embedding_file(EmbeddingRegistry& registry,
                             const EmbeddingCatalogEntry& entry,
                             bool overwrite) {
    validate_catalog_entry(entry, registry.dim());
    auto loaded = load_and_inspect(entry.file, registry.dim());
    if (!entry.sha256.empty() && entry.sha256 != loaded.info.sha256)
        fail(CHELSEA_ERR_INVALID_ARGUMENT,
             "Embedding file sha256 mismatch for '" + entry.id + "': got " +
                 loaded.info.sha256 + ", expected " + entry.sha256 +
                 " (" + entry.file + ")");
    registry.register_embedding(entry.id.c_str(), loaded.values.data(),
                                loaded.values.size(), overwrite);
}

} // namespace chelsea_abi
