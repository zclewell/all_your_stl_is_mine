// packages/wasm-geometry/src/geometry.c
// Zero-dependency freestanding C11 -> WebAssembly 3D geometry parser and STL exporter.
// Compiled via: clang --target=wasm32 -O3 -nostdlib + wasm-ld

#include <stdint.h>
#include <stddef.h>

#define WASM_EXPORT(name) __attribute__((export_name(name)))

#define STATUS_OK 0u
#define STATUS_ERR_INVALID_INPUT 1u
#define STATUS_ERR_OOM 2u
#define STATUS_ERR_EMPTY 3u

extern uint8_t __heap_base;

static uint32_t g_heap_ptr = 0;

typedef struct {
  uint32_t status;
  uint32_t triangle_count;
  uint32_t positions_ptr;
  uint32_t normals_ptr;
  float min_x;
  float min_y;
  float min_z;
  float max_x;
  float max_y;
  float max_z;
  float surface_area;
  float volume;
} ParseResult;

static ParseResult g_result;

static inline uint32_t align16(uint32_t v) {
  return (v + 15u) & ~15u;
}

WASM_EXPORT("get_result_ptr")
uint32_t get_result_ptr(void) {
  return (uint32_t)(uintptr_t)&g_result;
}

WASM_EXPORT("wasm_reset_heap")
void wasm_reset_heap(void) {
  g_heap_ptr = align16((uint32_t)(uintptr_t)&__heap_base);
}

WASM_EXPORT("wasm_alloc")
uint32_t wasm_alloc(uint32_t size) {
  if (g_heap_ptr == 0) {
    wasm_reset_heap();
  }
  uint32_t aligned = align16(size == 0 ? 16u : size);
  if (aligned < size) return 0; // overflow

  uint32_t start = g_heap_ptr;
  uint32_t end = start + aligned;
  if (end < start) return 0; // overflow

  uint32_t current_pages = (uint32_t)__builtin_wasm_memory_size(0);
  uint32_t current_bytes = current_pages << 16;
  if (end > current_bytes) {
    uint32_t deficit = end - current_bytes;
    uint32_t grow_pages = (deficit + 65535u) >> 16;
    if (grow_pages < 16u) grow_pages = 16u;
    int32_t prev = __builtin_wasm_memory_grow(0, grow_pages);
    if (prev < 0) return 0;
  }

  g_heap_ptr = end;
  return start;
}

static void mem_copy(void* dst, const void* src, uint32_t n) {
  uint8_t* d = (uint8_t*)dst;
  const uint8_t* s = (const uint8_t*)src;
  for (uint32_t i = 0; i < n; i++) {
    d[i] = s[i];
  }
}

static void mem_zero(void* dst, uint32_t n) {
  uint8_t* d = (uint8_t*)dst;
  for (uint32_t i = 0; i < n; i++) {
    d[i] = 0;
  }
}

static inline int is_finite_f32(float x) {
  union { float f; uint32_t u; } v;
  v.f = x;
  return (v.u & 0x7f800000u) != 0x7f800000u;
}

static inline uint32_t read_u32_le(const uint8_t* p) {
  return ((uint32_t)p[0]) |
         ((uint32_t)p[1] << 8) |
         ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}

static inline float read_f32_le(const uint8_t* p) {
  union { uint32_t u; float f; } v;
  v.u = read_u32_le(p);
  return v.f;
}

static inline void write_u32_le(uint8_t* p, uint32_t val) {
  p[0] = (uint8_t)(val & 0xffu);
  p[1] = (uint8_t)((val >> 8) & 0xffu);
  p[2] = (uint8_t)((val >> 16) & 0xffu);
  p[3] = (uint8_t)((val >> 24) & 0xffu);
}

static inline void write_f32_le(uint8_t* p, float val) {
  union { float f; uint32_t u; } v;
  v.f = is_finite_f32(val) ? val : 0.0f;
  write_u32_le(p, v.u);
}

static inline void compute_face_normal_and_area(
    float ax, float ay, float az,
    float bx, float by, float bz,
    float cx, float cy, float cz,
    float* nx, float* ny, float* nz,
    float* out_area) {
  float ux = bx - ax, uy = by - ay, uz = bz - az;
  float vx = cx - ax, vy = cy - ay, vz = cz - az;
  float rx = uy * vz - uz * vy;
  float ry = uz * vx - ux * vz;
  float rz = ux * vy - uy * vx;
  float len = __builtin_sqrtf(rx * rx + ry * ry + rz * rz);
  if (out_area) *out_area = 0.5f * len;
  if (len > 1e-12f) {
    float inv = 1.0f / len;
    *nx = rx * inv;
    *ny = ry * inv;
    *nz = rz * inv;
  } else {
    *nx = 0.0f;
    *ny = 0.0f;
    *nz = 1.0f;
  }
}

typedef struct {
  int initialized;
  float min_x, min_y, min_z;
  float max_x, max_y, max_z;
  double ref_x, ref_y, ref_z;
  double area_sum;
  double vol6_sum;
} MeshStats;

static void stats_init(MeshStats* s) {
  s->initialized = 0;
  s->min_x = s->min_y = s->min_z = 0.0f;
  s->max_x = s->max_y = s->max_z = 0.0f;
  s->ref_x = s->ref_y = s->ref_z = 0.0;
  s->area_sum = 0.0;
  s->vol6_sum = 0.0;
}

static inline void stats_expand_point(MeshStats* s, float x, float y, float z) {
  if (!s->initialized) {
    s->initialized = 1;
    s->min_x = s->max_x = x;
    s->min_y = s->max_y = y;
    s->min_z = s->max_z = z;
    s->ref_x = (double)x;
    s->ref_y = (double)y;
    s->ref_z = (double)z;
    return;
  }
  if (x < s->min_x) s->min_x = x;
  if (y < s->min_y) s->min_y = y;
  if (z < s->min_z) s->min_z = z;
  if (x > s->max_x) s->max_x = x;
  if (y > s->max_y) s->max_y = y;
  if (z > s->max_z) s->max_z = z;
}

static inline void stats_add_triangle(
    MeshStats* s,
    float ax, float ay, float az,
    float bx, float by, float bz,
    float cx, float cy, float cz,
    float area) {
  stats_expand_point(s, ax, ay, az);
  stats_expand_point(s, bx, by, bz);
  stats_expand_point(s, cx, cy, cz);
  s->area_sum += (double)area;

  // Shift origin to first vertex to prevent catastrophic cancellation on off-origin CAD models
  double x0 = (double)ax - s->ref_x, y0 = (double)ay - s->ref_y, z0 = (double)az - s->ref_z;
  double x1 = (double)bx - s->ref_x, y1 = (double)by - s->ref_y, z1 = (double)bz - s->ref_z;
  double x2 = (double)cx - s->ref_x, y2 = (double)cy - s->ref_y, z2 = (double)cz - s->ref_z;

  double cxp = y1 * z2 - z1 * y2;
  double cyp = z1 * x2 - x1 * z2;
  double czp = x1 * y2 - y1 * x2;
  s->vol6_sum += x0 * cxp + y0 * cyp + z0 * czp;
}

static void finish_result(
    uint32_t status,
    uint32_t tri_count,
    uint32_t pos_ptr,
    uint32_t norm_ptr,
    const MeshStats* s) {
  g_result.status = status;
  g_result.triangle_count = tri_count;
  g_result.positions_ptr = pos_ptr;
  g_result.normals_ptr = norm_ptr;
  if (s && s->initialized) {
    g_result.min_x = s->min_x;
    g_result.min_y = s->min_y;
    g_result.min_z = s->min_z;
    g_result.max_x = s->max_x;
    g_result.max_y = s->max_y;
    g_result.max_z = s->max_z;
    g_result.surface_area = (float)s->area_sum;
    double vol = s->vol6_sum / 6.0;
    g_result.volume = (float)(vol < 0.0 ? -vol : vol);
  } else {
    g_result.min_x = g_result.min_y = g_result.min_z = 0.0f;
    g_result.max_x = g_result.max_y = g_result.max_z = 0.0f;
    g_result.surface_area = 0.0f;
    g_result.volume = 0.0f;
  }
}

// Growable float vector backed by the bump allocator
typedef struct {
  float* data;
  uint32_t len;
  uint32_t cap;
} FloatVec;

static int fvec_init(FloatVec* v, uint32_t initial_cap) {
  uint32_t ptr = wasm_alloc(initial_cap * sizeof(float));
  if (!ptr) return 0;
  v->data = (float*)(uintptr_t)ptr;
  v->len = 0;
  v->cap = initial_cap;
  return 1;
}

static int fvec_reserve(FloatVec* v, uint32_t extra) {
  uint32_t needed = v->len + extra;
  if (needed < v->len) return 0;
  if (needed <= v->cap) return 1;
  uint32_t new_cap = v->cap ? v->cap : 1024u;
  while (new_cap < needed) {
    if (new_cap > 0x3fffffffu) {
      new_cap = needed;
      break;
    }
    new_cap <<= 1;
  }
  uint32_t new_ptr = wasm_alloc(new_cap * sizeof(float));
  if (!new_ptr) return 0;
  float* new_data = (float*)(uintptr_t)new_ptr;
  if (v->len > 0) {
    mem_copy(new_data, v->data, v->len * sizeof(float));
  }
  v->data = new_data;
  v->cap = new_cap;
  return 1;
}

static inline int fvec_push3(FloatVec* v, float a, float b, float c) {
  if (!fvec_reserve(v, 3u)) return 0;
  uint32_t idx = v->len;
  v->data[idx] = a;
  v->data[idx + 1] = b;
  v->data[idx + 2] = c;
  v->len = idx + 3u;
  return 1;
}

static inline int fvec_push9(
    FloatVec* v,
    float a0, float a1, float a2,
    float b0, float b1, float b2,
    float c0, float c1, float c2) {
  if (!fvec_reserve(v, 9u)) return 0;
  uint32_t idx = v->len;
  v->data[idx] = a0; v->data[idx + 1] = a1; v->data[idx + 2] = a2;
  v->data[idx + 3] = b0; v->data[idx + 4] = b1; v->data[idx + 5] = b2;
  v->data[idx + 6] = c0; v->data[idx + 7] = c1; v->data[idx + 8] = c2;
  v->len = idx + 9u;
  return 1;
}

// Fast ASCII float parser (zero heap allocations, handles scientific notation)
static inline int is_ws(uint8_t c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static inline void skip_ws(const uint8_t** p, const uint8_t* end) {
  while (*p < end && is_ws(**p)) (*p)++;
}

static inline void skip_hspace(const uint8_t** p, const uint8_t* end) {
  while (*p < end && (**p == ' ' || **p == '\t')) (*p)++;
}

static inline void skip_line(const uint8_t** p, const uint8_t* end) {
  while (*p < end && **p != '\n') (*p)++;
  if (*p < end && **p == '\n') (*p)++;
}

static const double POW10_TABLE[23] = {
  1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7,
  1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
  1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
};

static int parse_f32_token(const uint8_t** p, const uint8_t* end, float* out) {
  const uint8_t* s = *p;
  while (s < end && (*s == ' ' || *s == '\t')) s++;
  if (s >= end) return 0;

  int neg = 0;
  if (*s == '-') { neg = 1; s++; }
  else if (*s == '+') { s++; }

  double val = 0.0;
  int digits = 0;
  while (s < end && *s >= '0' && *s <= '9') {
    val = val * 10.0 + (double)(*s - '0');
    digits++;
    s++;
  }

  if (s < end && *s == '.') {
    s++;
    double frac_scale = 0.1;
    while (s < end && *s >= '0' && *s <= '9') {
      val += (double)(*s - '0') * frac_scale;
      frac_scale *= 0.1;
      digits++;
      s++;
    }
  }

  if (digits == 0) return 0;

  if (s < end && (*s == 'e' || *s == 'E')) {
    const uint8_t* exp_start = s;
    s++;
    int exp_neg = 0;
    if (s < end && *s == '-') { exp_neg = 1; s++; }
    else if (s < end && *s == '+') { s++; }

    int exp_val = 0;
    int exp_digits = 0;
    while (s < end && *s >= '0' && *s <= '9') {
      if (exp_val < 1000) exp_val = exp_val * 10 + (int)(*s - '0');
      exp_digits++;
      s++;
    }
    if (exp_digits == 0) {
      s = exp_start;
    } else {
      double scale = 1.0;
      if (exp_val <= 22) {
        scale = POW10_TABLE[exp_val];
      } else {
        double base = 10.0;
        int e = exp_val;
        while (e > 0) {
          if (e & 1) scale *= base;
          base *= base;
          e >>= 1;
        }
      }
      if (exp_neg) val /= scale;
      else val *= scale;
    }
  }

  *p = s;
  float res = (float)(neg ? -val : val);
  *out = is_finite_f32(res) ? res : 0.0f;
  return 1;
}

static int parse_i32_token(const uint8_t** p, const uint8_t* end, int32_t* out) {
  const uint8_t* s = *p;
  if (s >= end) return 0;
  int neg = 0;
  if (*s == '-') { neg = 1; s++; }
  else if (*s == '+') { s++; }
  if (s >= end || *s < '0' || *s > '9') return 0;
  int64_t val = 0;
  while (s < end && *s >= '0' && *s <= '9') {
    val = val * 10 + (*s - '0');
    s++;
  }
  *p = s;
  *out = (int32_t)(neg ? -val : val);
  return 1;
}

static inline int match_kw_ci(const uint8_t* p, const uint8_t* end, const char* kw, uint32_t kw_len) {
  if ((uint32_t)(end - p) < kw_len) return 0;
  for (uint32_t i = 0; i < kw_len; i++) {
    uint8_t c = p[i];
    if (c >= 'A' && c <= 'Z') c += 32;
    if (c != (uint8_t)kw[i]) return 0;
  }
  if ((uint32_t)(end - p) > kw_len) {
    uint8_t next = p[kw_len];
    if (!is_ws(next) && next != 0) return 0;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// 1. Binary & ASCII STL Parser
// ---------------------------------------------------------------------------

static uint32_t parse_stl_binary_internal(const uint8_t* data, uint32_t len) {
  if (len < 84u) {
    finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
    return STATUS_ERR_INVALID_INPUT;
  }

  uint32_t tri_count = read_u32_le(data + 80);
  uint64_t expected = 84ull + (uint64_t)tri_count * 50ull;
  if (tri_count == 0 || expected > (uint64_t)len || tri_count > 30000000u) {
    finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
    return STATUS_ERR_INVALID_INPUT;
  }

  uint32_t float_bytes = tri_count * 9u * (uint32_t)sizeof(float);
  uint32_t pos_ptr = wasm_alloc(float_bytes);
  uint32_t norm_ptr = wasm_alloc(float_bytes);
  if (!pos_ptr || !norm_ptr) {
    finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
    return STATUS_ERR_OOM;
  }

  float* positions = (float*)(uintptr_t)pos_ptr;
  float* normals = (float*)(uintptr_t)norm_ptr;
  MeshStats stats;
  stats_init(&stats);

  const uint8_t* cursor = data + 84;
  for (uint32_t i = 0; i < tri_count; i++) {
    float nx = read_f32_le(cursor + 0);
    float ny = read_f32_le(cursor + 4);
    float nz = read_f32_le(cursor + 8);

    float ax = read_f32_le(cursor + 12);
    float ay = read_f32_le(cursor + 16);
    float az = read_f32_le(cursor + 20);
    float bx = read_f32_le(cursor + 24);
    float by = read_f32_le(cursor + 28);
    float bz = read_f32_le(cursor + 32);
    float cx = read_f32_le(cursor + 36);
    float cy = read_f32_le(cursor + 40);
    float cz = read_f32_le(cursor + 44);
    cursor += 50;

    float cnx, cny, cnz, area;
    compute_face_normal_and_area(ax, ay, az, bx, by, bz, cx, cy, cz, &cnx, &cny, &cnz, &area);

    // Repair missing / zero / NaN normals emitted by many CAD tools
    float nlen2 = nx * nx + ny * ny + nz * nz;
    if (!is_finite_f32(nlen2) || nlen2 < 1e-6f) {
      nx = cnx; ny = cny; nz = cnz;
    }

    uint32_t base = i * 9u;
    positions[base + 0] = ax; positions[base + 1] = ay; positions[base + 2] = az;
    positions[base + 3] = bx; positions[base + 4] = by; positions[base + 5] = bz;
    positions[base + 6] = cx; positions[base + 7] = cy; positions[base + 8] = cz;

    normals[base + 0] = nx; normals[base + 1] = ny; normals[base + 2] = nz;
    normals[base + 3] = nx; normals[base + 4] = ny; normals[base + 5] = nz;
    normals[base + 6] = nx; normals[base + 7] = ny; normals[base + 8] = nz;

    stats_add_triangle(&stats, ax, ay, az, bx, by, bz, cx, cy, cz, area);
  }

  finish_result(STATUS_OK, tri_count, pos_ptr, norm_ptr, &stats);
  return STATUS_OK;
}

static uint32_t parse_stl_ascii_internal(const uint8_t* data, uint32_t len) {
  FloatVec pos, norm;
  uint32_t est_tris = len / 220u;
  if (est_tris < 256u) est_tris = 256u;
  if (!fvec_init(&pos, est_tris * 9u) || !fvec_init(&norm, est_tris * 9u)) {
    finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
    return STATUS_ERR_OOM;
  }

  MeshStats stats;
  stats_init(&stats);

  const uint8_t* p = data;
  const uint8_t* end = data + len;

  float fnx = 0.0f, fny = 0.0f, fnz = 0.0f;
  int has_facet_normal = 0;
  float vtx[9];
  int v_idx = 0;

  while (p < end) {
    skip_ws(&p, end);
    if (p >= end) break;

    if (match_kw_ci(p, end, "vertex", 6u)) {
      p += 6;
      float x, y, z;
      if (parse_f32_token(&p, end, &x) &&
          parse_f32_token(&p, end, &y) &&
          parse_f32_token(&p, end, &z)) {
        if (v_idx < 3) {
          vtx[v_idx * 3 + 0] = x;
          vtx[v_idx * 3 + 1] = y;
          vtx[v_idx * 3 + 2] = z;
          v_idx++;
        }
        if (v_idx == 3) {
          float cnx, cny, cnz, area;
          compute_face_normal_and_area(
              vtx[0], vtx[1], vtx[2],
              vtx[3], vtx[4], vtx[5],
              vtx[6], vtx[7], vtx[8],
              &cnx, &cny, &cnz, &area);

          float nx = fnx, ny = fny, nz = fnz;
          float nlen2 = nx * nx + ny * ny + nz * nz;
          if (!has_facet_normal || !is_finite_f32(nlen2) || nlen2 < 1e-6f) {
            nx = cnx; ny = cny; nz = cnz;
          }

          if (!fvec_push9(&pos,
                  vtx[0], vtx[1], vtx[2],
                  vtx[3], vtx[4], vtx[5],
                  vtx[6], vtx[7], vtx[8]) ||
              !fvec_push9(&norm,
                  nx, ny, nz,
                  nx, ny, nz,
                  nx, ny, nz)) {
            finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
            return STATUS_ERR_OOM;
          }
          stats_add_triangle(
              &stats,
              vtx[0], vtx[1], vtx[2],
              vtx[3], vtx[4], vtx[5],
              vtx[6], vtx[7], vtx[8],
              area);
          v_idx = 0;
        }
      }
      skip_line(&p, end);
    } else if (match_kw_ci(p, end, "facet", 5u)) {
      p += 5;
      skip_hspace(&p, end);
      has_facet_normal = 0;
      v_idx = 0;
      if (match_kw_ci(p, end, "normal", 6u)) {
        p += 6;
        if (parse_f32_token(&p, end, &fnx) &&
            parse_f32_token(&p, end, &fny) &&
            parse_f32_token(&p, end, &fnz)) {
          has_facet_normal = 1;
        }
      }
      skip_line(&p, end);
    } else {
      skip_line(&p, end);
    }
  }

  uint32_t tri_count = pos.len / 9u;
  if (tri_count == 0) {
    finish_result(STATUS_ERR_EMPTY, 0, 0, 0, NULL);
    return STATUS_ERR_EMPTY;
  }

  finish_result(STATUS_OK, tri_count, (uint32_t)(uintptr_t)pos.data, (uint32_t)(uintptr_t)norm.data, &stats);
  return STATUS_OK;
}

WASM_EXPORT("parse_stl")
uint32_t parse_stl(uint32_t input_ptr, uint32_t len) {
  if (!input_ptr || len < 15u) {
    finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
    return STATUS_ERR_INVALID_INPUT;
  }
  const uint8_t* data = (const uint8_t*)(uintptr_t)input_ptr;

  // Exact binary STL size match wins even when the 80-byte header starts with "solid "
  if (len >= 84u) {
    uint32_t tri_count = read_u32_le(data + 80);
    if (tri_count > 0 && 84ull + (uint64_t)tri_count * 50ull == (uint64_t)len) {
      return parse_stl_binary_internal(data, len);
    }
  }

  // Otherwise check for ASCII STL structure
  const uint8_t* p = data;
  const uint8_t* end = data + len;
  if (len >= 3u && p[0] == 0xefu && p[1] == 0xbbu && p[2] == 0xbfu) {
    p += 3;
  }
  skip_ws(&p, end);
  if (match_kw_ci(p, end, "solid", 5u)) {
    uint32_t ascii_status = parse_stl_ascii_internal(p, (uint32_t)(end - p));
    if (ascii_status == STATUS_OK) return STATUS_OK;
  }

  // Fallback for slightly padded binary STLs (trailing bytes after last triangle)
  if (len >= 134u) {
    return parse_stl_binary_internal(data, len);
  }

  finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
  return STATUS_ERR_INVALID_INPUT;
}

// ---------------------------------------------------------------------------
// 2. Wavefront OBJ Parser (supports quads, n-gons, negative indices, vn normals)
// ---------------------------------------------------------------------------

typedef struct {
  int32_t v;
  int32_t vn;
} ObjFaceVertex;

WASM_EXPORT("parse_obj")
uint32_t parse_obj(uint32_t input_ptr, uint32_t len) {
  if (!input_ptr || len == 0) {
    finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
    return STATUS_ERR_INVALID_INPUT;
  }

  const uint8_t* data = (const uint8_t*)(uintptr_t)input_ptr;
  const uint8_t* p = data;
  const uint8_t* end = data + len;

  if (len >= 3u && p[0] == 0xefu && p[1] == 0xbbu && p[2] == 0xbfu) {
    p += 3;
  }

  FloatVec verts, vnorms, out_pos, out_norm;
  if (!fvec_init(&verts, 1024u) ||
      !fvec_init(&vnorms, 1024u) ||
      !fvec_init(&out_pos, 2048u) ||
      !fvec_init(&out_norm, 2048u)) {
    finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
    return STATUS_ERR_OOM;
  }

  MeshStats stats;
  stats_init(&stats);

  ObjFaceVertex poly[64];

  while (p < end) {
    skip_hspace(&p, end);
    if (p >= end) break;
    if (*p == '\n' || *p == '\r') {
      p++;
      continue;
    }

    if (*p == 'v' && (p + 1 < end)) {
      uint8_t next = p[1];
      if (next == ' ' || next == '\t') {
        p += 2;
        float x, y, z;
        if (parse_f32_token(&p, end, &x) &&
            parse_f32_token(&p, end, &y) &&
            parse_f32_token(&p, end, &z)) {
          if (!fvec_push3(&verts, x, y, z)) {
            finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
            return STATUS_ERR_OOM;
          }
        }
        skip_line(&p, end);
        continue;
      } else if (next == 'n' && p + 2 < end && (p[2] == ' ' || p[2] == '\t')) {
        p += 3;
        float nx, ny, nz;
        if (parse_f32_token(&p, end, &nx) &&
            parse_f32_token(&p, end, &ny) &&
            parse_f32_token(&p, end, &nz)) {
          if (!fvec_push3(&vnorms, nx, ny, nz)) {
            finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
            return STATUS_ERR_OOM;
          }
        }
        skip_line(&p, end);
        continue;
      }
    } else if (*p == 'f' && (p + 1 < end) && (p[1] == ' ' || p[1] == '\t')) {
      p += 2;
      uint32_t poly_len = 0;
      uint32_t v_count = verts.len / 3u;
      uint32_t vn_count = vnorms.len / 3u;

      while (p < end && *p != '\n' && *p != '\r') {
        skip_hspace(&p, end);
        if (p >= end || *p == '\n' || *p == '\r' || *p == '#') break;

        int32_t vi = 0, vni = 0;
        if (!parse_i32_token(&p, end, &vi)) {
          // Skip unknown token
          while (p < end && !is_ws(*p)) p++;
          continue;
        }
        if (p < end && *p == '/') {
          p++;
          if (p < end && *p != '/' && !is_ws(*p)) {
            int32_t unused_vt = 0;
            parse_i32_token(&p, end, &unused_vt);
          }
          if (p < end && *p == '/') {
            p++;
            if (p < end && !is_ws(*p)) {
              parse_i32_token(&p, end, &vni);
            }
          }
        }

        // Resolve 1-based / negative OBJ indices into 0-based indices
        int32_t rv = vi > 0 ? (vi - 1) : (vi < 0 ? ((int32_t)v_count + vi) : -1);
        int32_t rvn = vni > 0 ? (vni - 1) : (vni < 0 ? ((int32_t)vn_count + vni) : -1);

        if (rv >= 0 && (uint32_t)rv < v_count && poly_len < 64u) {
          poly[poly_len].v = rv;
          poly[poly_len].vn = (rvn >= 0 && (uint32_t)rvn < vn_count) ? rvn : -1;
          poly_len++;
        }
      }

      // Fan-triangulate polygon (works for tris, quads, and convex n-gons)
      for (uint32_t k = 1u; k + 1u < poly_len; k++) {
        uint32_t i0 = (uint32_t)poly[0].v * 3u;
        uint32_t i1 = (uint32_t)poly[k].v * 3u;
        uint32_t i2 = (uint32_t)poly[k + 1u].v * 3u;

        float ax = verts.data[i0], ay = verts.data[i0 + 1], az = verts.data[i0 + 2];
        float bx = verts.data[i1], by = verts.data[i1 + 1], bz = verts.data[i1 + 2];
        float cx = verts.data[i2], cy = verts.data[i2 + 1], cz = verts.data[i2 + 2];

        float fnx, fny, fnz, area;
        compute_face_normal_and_area(ax, ay, az, bx, by, bz, cx, cy, cz, &fnx, &fny, &fnz, &area);

        float n0x = fnx, n0y = fny, n0z = fnz;
        float n1x = fnx, n1y = fny, n1z = fnz;
        float n2x = fnx, n2y = fny, n2z = fnz;

        if (poly[0].vn >= 0 && poly[k].vn >= 0 && poly[k + 1u].vn >= 0) {
          uint32_t ni0 = (uint32_t)poly[0].vn * 3u;
          uint32_t ni1 = (uint32_t)poly[k].vn * 3u;
          uint32_t ni2 = (uint32_t)poly[k + 1u].vn * 3u;
          n0x = vnorms.data[ni0]; n0y = vnorms.data[ni0 + 1]; n0z = vnorms.data[ni0 + 2];
          n1x = vnorms.data[ni1]; n1y = vnorms.data[ni1 + 1]; n1z = vnorms.data[ni1 + 2];
          n2x = vnorms.data[ni2]; n2y = vnorms.data[ni2 + 1]; n2z = vnorms.data[ni2 + 2];
        }

        if (!fvec_push9(&out_pos, ax, ay, az, bx, by, bz, cx, cy, cz) ||
            !fvec_push9(&out_norm, n0x, n0y, n0z, n1x, n1y, n1z, n2x, n2y, n2z)) {
          finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
          return STATUS_ERR_OOM;
        }
        stats_add_triangle(&stats, ax, ay, az, bx, by, bz, cx, cy, cz, area);
      }

      skip_line(&p, end);
      continue;
    }

    skip_line(&p, end);
  }

  uint32_t tri_count = out_pos.len / 9u;
  if (tri_count == 0) {
    finish_result(STATUS_ERR_EMPTY, 0, 0, 0, NULL);
    return STATUS_ERR_EMPTY;
  }

  finish_result(
      STATUS_OK,
      tri_count,
      (uint32_t)(uintptr_t)out_pos.data,
      (uint32_t)(uintptr_t)out_norm.data,
      &stats);
  return STATUS_OK;
}

// ---------------------------------------------------------------------------
// 3. 3MF XML Mesh Parser (parses <mesh><vertices>...</vertices><triangles>...</triangles></mesh>)
// ---------------------------------------------------------------------------

static int tag_matches(const uint8_t* p, const uint8_t* end, const char* name, uint32_t name_len) {
  if ((uint32_t)(end - p) < name_len) return 0;
  for (uint32_t i = 0; i < name_len; i++) {
    uint8_t c = p[i];
    if (c >= 'A' && c <= 'Z') c += 32;
    if (c != (uint8_t)name[i]) return 0;
  }
  if ((uint32_t)(end - p) > name_len) {
    uint8_t next = p[name_len];
    if (!is_ws(next) && next != '>' && next != '/') return 0;
  }
  return 1;
}

static int parse_xml_attr_value(
    const uint8_t* tag_start,
    const uint8_t* tag_end,
    const char* attr,
    uint32_t attr_len,
    const uint8_t** val_start,
    const uint8_t** val_end) {
  const uint8_t* p = tag_start;
  while (p < tag_end) {
    // Advance to attribute boundary
    while (p < tag_end && !is_ws(*p)) p++;
    while (p < tag_end && is_ws(*p)) p++;
    if (p >= tag_end) break;

    if ((uint32_t)(tag_end - p) > attr_len) {
      int eq = 1;
      for (uint32_t i = 0; i < attr_len; i++) {
        uint8_t c = p[i];
        if (c >= 'A' && c <= 'Z') c += 32;
        if (c != (uint8_t)attr[i]) { eq = 0; break; }
      }
      if (eq) {
        const uint8_t* q = p + attr_len;
        while (q < tag_end && is_ws(*q)) q++;
        if (q < tag_end && *q == '=') {
          q++;
          while (q < tag_end && is_ws(*q)) q++;
          if (q < tag_end && (*q == '"' || *q == '\'')) {
            uint8_t quote = *q++;
            const uint8_t* vs = q;
            while (q < tag_end && *q != quote) q++;
            if (q < tag_end) {
              *val_start = vs;
              *val_end = q;
              return 1;
            }
          }
        }
      }
    }
    // Skip quoted string if any
    while (p < tag_end && *p != '=' && !is_ws(*p)) p++;
    if (p < tag_end && *p == '=') {
      p++;
      while (p < tag_end && is_ws(*p)) p++;
      if (p < tag_end && (*p == '"' || *p == '\'')) {
        uint8_t quote = *p++;
        while (p < tag_end && *p != quote) p++;
        if (p < tag_end) p++;
      }
    }
  }
  return 0;
}

WASM_EXPORT("parse_3mf_xml")
uint32_t parse_3mf_xml(uint32_t input_ptr, uint32_t len) {
  if (!input_ptr || len < 16u) {
    finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
    return STATUS_ERR_INVALID_INPUT;
  }

  const uint8_t* p = (const uint8_t*)(uintptr_t)input_ptr;
  const uint8_t* end = p + len;

  FloatVec local_verts, out_pos, out_norm;
  if (!fvec_init(&local_verts, 1024u) ||
      !fvec_init(&out_pos, 2048u) ||
      !fvec_init(&out_norm, 2048u)) {
    finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
    return STATUS_ERR_OOM;
  }

  MeshStats stats;
  stats_init(&stats);

  while (p < end) {
    while (p < end && *p != '<') p++;
    if (p >= end) break;
    p++; // skip '<'
    if (p >= end) break;

    // Skip comments / declarations / closing tags except </mesh>
    if (*p == '!' || *p == '?') {
      while (p < end && *p != '>') p++;
      if (p < end) p++;
      continue;
    }

    const uint8_t* tag_end = p;
    while (tag_end < end && *tag_end != '>') tag_end++;
    if (tag_end >= end) break;

    if (*p == '/') {
      // Closing tag: reset local vertex table on </mesh>
      if (tag_matches(p + 1, tag_end, "mesh", 4u)) {
        local_verts.len = 0;
      }
      p = tag_end + 1;
      continue;
    }

    if (tag_matches(p, tag_end, "mesh", 4u)) {
      local_verts.len = 0;
    } else if (tag_matches(p, tag_end, "vertex", 6u)) {
      const uint8_t *xs, *xe, *ys, *ye, *zs, *ze;
      if (parse_xml_attr_value(p, tag_end, "x", 1u, &xs, &xe) &&
          parse_xml_attr_value(p, tag_end, "y", 1u, &ys, &ye) &&
          parse_xml_attr_value(p, tag_end, "z", 1u, &zs, &ze)) {
        float x, y, z;
        if (parse_f32_token(&xs, xe, &x) &&
            parse_f32_token(&ys, ye, &y) &&
            parse_f32_token(&zs, ze, &z)) {
          if (!fvec_push3(&local_verts, x, y, z)) {
            finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
            return STATUS_ERR_OOM;
          }
        }
      }
    } else if (tag_matches(p, tag_end, "triangle", 8u)) {
      const uint8_t *s1, *e1, *s2, *e2, *s3, *e3;
      if (parse_xml_attr_value(p, tag_end, "v1", 2u, &s1, &e1) &&
          parse_xml_attr_value(p, tag_end, "v2", 2u, &s2, &e2) &&
          parse_xml_attr_value(p, tag_end, "v3", 2u, &s3, &e3)) {
        int32_t v1 = -1, v2 = -1, v3 = -1;
        if (parse_i32_token(&s1, e1, &v1) &&
            parse_i32_token(&s2, e2, &v2) &&
            parse_i32_token(&s3, e3, &v3)) {
          uint32_t v_count = local_verts.len / 3u;
          if (v1 >= 0 && v2 >= 0 && v3 >= 0 &&
              (uint32_t)v1 < v_count &&
              (uint32_t)v2 < v_count &&
              (uint32_t)v3 < v_count) {
            uint32_t i0 = (uint32_t)v1 * 3u;
            uint32_t i1 = (uint32_t)v2 * 3u;
            uint32_t i2 = (uint32_t)v3 * 3u;
            float ax = local_verts.data[i0], ay = local_verts.data[i0 + 1], az = local_verts.data[i0 + 2];
            float bx = local_verts.data[i1], by = local_verts.data[i1 + 1], bz = local_verts.data[i1 + 2];
            float cx = local_verts.data[i2], cy = local_verts.data[i2 + 1], cz = local_verts.data[i2 + 2];

            float nx, ny, nz, area;
            compute_face_normal_and_area(ax, ay, az, bx, by, bz, cx, cy, cz, &nx, &ny, &nz, &area);

            if (!fvec_push9(&out_pos, ax, ay, az, bx, by, bz, cx, cy, cz) ||
                !fvec_push9(&out_norm, nx, ny, nz, nx, ny, nz, nx, ny, nz)) {
              finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
              return STATUS_ERR_OOM;
            }
            stats_add_triangle(&stats, ax, ay, az, bx, by, bz, cx, cy, cz, area);
          }
        }
      }
    }

    p = tag_end + 1;
  }

  uint32_t tri_count = out_pos.len / 9u;
  if (tri_count == 0) {
    finish_result(STATUS_ERR_EMPTY, 0, 0, 0, NULL);
    return STATUS_ERR_EMPTY;
  }

  finish_result(
      STATUS_OK,
      tri_count,
      (uint32_t)(uintptr_t)out_pos.data,
      (uint32_t)(uintptr_t)out_norm.data,
      &stats);
  return STATUS_OK;
}

// ---------------------------------------------------------------------------
// 4. Binary STL Exporter (packs any Float32Array positions into spec-valid Binary STL)
// ---------------------------------------------------------------------------

WASM_EXPORT("export_stl_binary")
uint32_t export_stl_binary(uint32_t positions_ptr, uint32_t tri_count) {
  if (!positions_ptr || tri_count == 0 || tri_count > 30000000u) {
    finish_result(STATUS_ERR_INVALID_INPUT, 0, 0, 0, NULL);
    return STATUS_ERR_INVALID_INPUT;
  }

  uint64_t total_bytes_64 = 84ull + (uint64_t)tri_count * 50ull;
  if (total_bytes_64 > 0x7fffffffu) {
    finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
    return STATUS_ERR_OOM;
  }

  uint32_t total_bytes = (uint32_t)total_bytes_64;
  uint32_t out_ptr = wasm_alloc(total_bytes);
  if (!out_ptr) {
    finish_result(STATUS_ERR_OOM, 0, 0, 0, NULL);
    return STATUS_ERR_OOM;
  }

  uint8_t* out = (uint8_t*)(uintptr_t)out_ptr;
  mem_zero(out, 80u);
  static const char HEADER[] = "Exported by All Your STL Are Mine (WASM)";
  mem_copy(out, HEADER, (uint32_t)(sizeof(HEADER) - 1u));
  write_u32_le(out + 80, tri_count);

  const float* pos = (const float*)(uintptr_t)positions_ptr;
  uint8_t* cursor = out + 84;
  for (uint32_t i = 0; i < tri_count; i++) {
    uint32_t base = i * 9u;
    float ax = pos[base + 0], ay = pos[base + 1], az = pos[base + 2];
    float bx = pos[base + 3], by = pos[base + 4], bz = pos[base + 5];
    float cx = pos[base + 6], cy = pos[base + 7], cz = pos[base + 8];

    float nx, ny, nz;
    compute_face_normal_and_area(ax, ay, az, bx, by, bz, cx, cy, cz, &nx, &ny, &nz, NULL);

    write_f32_le(cursor + 0, nx);
    write_f32_le(cursor + 4, ny);
    write_f32_le(cursor + 8, nz);
    write_f32_le(cursor + 12, ax);
    write_f32_le(cursor + 16, ay);
    write_f32_le(cursor + 20, az);
    write_f32_le(cursor + 24, bx);
    write_f32_le(cursor + 28, by);
    write_f32_le(cursor + 32, bz);
    write_f32_le(cursor + 36, cx);
    write_f32_le(cursor + 40, cy);
    write_f32_le(cursor + 44, cz);
    cursor[48] = 0;
    cursor[49] = 0;
    cursor += 50;
  }

  // Reuse positions_ptr = output buffer ptr, normals_ptr = output byte length
  finish_result(STATUS_OK, tri_count, out_ptr, total_bytes, NULL);
  return STATUS_OK;
}
