/*
 * The agent for libcurl. It is loaded into a program by LD_PRELOAD and stands in
 * front of a few functions of libcurl, which it calls in turn. src/curl.ts
 * compiles it and says which programs get it: `curl` in the scripts that
 * netbridge runs, and a program in C or C++ that it starts itself.
 *
 * - libcurl tells a debug function all that it sends and gets. That is what the
 *   collector hears. The app may have such a function of its own, or want to
 *   have it all printed, and gets that as it would without us.
 * - No option that it sets stays. An app that uses a handle again finds it the
 *   way it has left it.
 * - No thread, and no lock is held while libcurl or the app is at work. A
 *   program waits for the collector twice at most, and no longer than PATIENCE:
 *   with the first call, as there may be a mock rule for it, and when it ends.
 *   If the first wait was in vain, there is no second one.
 * - It needs no header of libcurl. The numbers in here are part of its ABI.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* The argument of curl_easy_setopt() is read as a pointer and handed on, whatever it is. */
_Static_assert(sizeof(long) == 8 && sizeof(void *) == 8, "64 bits only");

#define EXPORT __attribute__((visibility("default")))

enum {
  OPT_PORT = 3, OPT_TIMEOUT = 13, OPT_VERBOSE = 41, OPT_NOBODY = 44, OPT_UPLOAD = 46, OPT_POST = 47,
  OPT_FOLLOWLOCATION = 52, OPT_PUT = 54, OPT_HTTPGET = 80, OPT_HTTP_VERSION = 84, OPT_LOCALPORT = 139,
  OPT_TIMEOUT_MS = 155, OPT_PROTOCOLS = 181, OPT_HAPROXYPROTOCOL = 274,
  OPT_URL = 10002, OPT_PROXY = 10004, OPT_ERRORBUFFER = 10010, OPT_POSTFIELDS = 10015, OPT_HTTPPOST = 10024,
  OPT_CUSTOMREQUEST = 10036, OPT_STDERR = 10037, OPT_INTERFACE = 10062, OPT_DEBUGDATA = 10095,
  OPT_COPYPOSTFIELDS = 10165, OPT_UNIX_SOCKET_PATH = 10231, OPT_DEFAULT_PROTOCOL = 10238, OPT_CONNECT_TO = 10243,
  OPT_PRE_PROXY = 10262, OPT_ABSTRACT_UNIX_SOCKET = 10264, OPT_REQUEST_TARGET = 10266, OPT_MIMEPOST = 10269,
  OPT_CURLU = 10282, OPT_AWS_SIGV4 = 10305, OPT_PROTOCOLS_STR = 10318, OPT_WRITEDATA = 10001, OPT_HEADERDATA = 10029,
  OPT_WRITEFUNCTION = 20011, OPT_HEADERFUNCTION = 20079, OPT_DEBUGFUNCTION = 20094,
};
enum { INFO_EFFECTIVE_URL = 0x100001, INFO_REDIRECT_URL = 0x10001f, INFO_RESPONSE_CODE = 0x200002 };
enum { TEXT, HEADER_IN, HEADER_OUT, DATA_IN, DATA_OUT };
enum { COULDNT_CONNECT = 7, WRITE_ERROR = 23, TIMED_OUT = 28, ABORTED = 42 };

/* What curl_multi_info_read() returns. */
struct message {
  int kind;
  void *easy;
  union {
    void *whatever;
    int result;
  } data;
};

typedef int (*debug_fn)(void *, int, char *, size_t, void *);
typedef size_t (*write_fn)(char *, size_t, size_t, void *);

/* Milliseconds that a program may wait for the collector. */
#define PATIENCE 2000
/* The same for a connection. */
#define DIAL_PATIENCE 300
/* Milliseconds until the next try, once the collector is gone. Twice as many after each that failed. */
#define RETRY 1000
#define MAX_RETRY 60000
/* Bytes that may wait for a slow collector. Past it messages go without their bodies, past twice that not at all. */
#define MAX_UNSENT (32 * 1024 * 1024)
/* Milliseconds between two messages that have nothing but a number of bytes. */
#define COUNT_EVERY 100
/* Bytes that the headers of one message may have. */
#define MAX_HEAD (1024 * 1024)

/* ------------------------------------------------------------------------- */
/* Text                                                                      */
/* ------------------------------------------------------------------------- */

struct text {
  char *at;
  size_t size, room;
  /* There was no memory for all of it. */
  bool broken;
};

static void add(struct text *text, const char *data, size_t size) {
  if (text->broken) return;
  if (text->size + size + 1 > text->room) {
    size_t room = (text->size + size + 1) * 2;
    char *more = realloc(text->at, room);
    if (!more) {
      text->broken = true;
      return;
    }
    text->at = more;
    text->room = room;
  }
  if (size) memcpy(text->at + text->size, data, size);
  text->size += size;
  text->at[text->size] = 0;
}

static void say(struct text *text, const char *words) { add(text, words, strlen(words)); }

static void drop(struct text *text) {
  free(text->at);
  *text = (struct text){0};
}

__attribute__((format(printf, 2, 3))) static void sayf(struct text *text, const char *format, ...) {
  char line[512];
  va_list values;
  va_start(values, format);
  int size = vsnprintf(line, sizeof line, format, values);
  va_end(values);
  if (size > 0) add(text, line, (size_t)size < sizeof line ? (size_t)size : sizeof line - 1);
}

/* As a string of JSON. The collector puts a sign in place of bytes that are no UTF-8. */
static void quote(struct text *text, const char *data, size_t size) {
  add(text, "\"", 1);
  size_t from = 0;
  for (size_t i = 0; i < size; i++) {
    unsigned char c = (unsigned char)data[i];
    if (c >= 0x20 && c != '"' && c != '\\') continue;
    add(text, data + from, i - from);
    sayf(text, "\\u%04x", c);
    from = i + 1;
  }
  add(text, data + from, size - from);
  add(text, "\"", 1);
}

static void quote_words(struct text *text, const char *words) { quote(text, words, strlen(words)); }

static void base64(struct text *text, const unsigned char *data, size_t size) {
  static const char signs[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  char out[1024];
  size_t n = 0;
  for (size_t i = 0; i < size; i += 3) {
    size_t left = size - i;
    unsigned bits = (unsigned)data[i] << 16 | (left > 1 ? (unsigned)data[i + 1] << 8 : 0) | (left > 2 ? data[i + 2] : 0);
    out[n++] = signs[bits >> 18];
    out[n++] = signs[bits >> 12 & 63];
    out[n++] = left > 1 ? signs[bits >> 6 & 63] : '=';
    out[n++] = left > 2 ? signs[bits & 63] : '=';
    if (n == sizeof out) {
      add(text, out, n);
      n = 0;
    }
  }
  add(text, out, n);
}

static char *copy_of(const char *words) { return words ? strdup(words) : NULL; }

static bool starts(const char *text, const char *with) { return strncmp(text, with, strlen(with)) == 0; }

/* ------------------------------------------------------------------------- */
/* Time                                                                      */
/* ------------------------------------------------------------------------- */

static double clock_ms(clockid_t clock) {
  struct timespec now = {0};
  clock_gettime(clock, &now);
  return (double)now.tv_sec * 1000 + (double)now.tv_nsec / 1e6;
}

/* Milliseconds of a clock that never jumps. */
static double now(void) { return clock_ms(CLOCK_MONOTONIC); }

static void wait_ms(double ms) {
  double till = now() + ms;
  for (double left = ms; left > 0; left = till - now()) {
    struct timespec nap = {(time_t)(left / 1000), (long)((left - (double)(long)(left / 1000) * 1000) * 1e6)};
    nanosleep(&nap, NULL);
  }
}

/* ------------------------------------------------------------------------- */
/* The functions of libcurl                                                  */
/* ------------------------------------------------------------------------- */

/* The one of libcurl, looked for the first time it is needed: a library may use libcurl before our own start. */
static void *real(void **kept, const char *name) {
  void *found = __atomic_load_n(kept, __ATOMIC_ACQUIRE);
  if (!found) {
#ifdef VERSION /* of its symbols. Another libcurl in the same process has another one, and is left alone. */
    found = dlvsym(RTLD_NEXT, name, VERSION);
#else
    found = dlsym(RTLD_NEXT, name);
#endif
    __atomic_store_n(kept, found, __ATOMIC_RELEASE);
  }
  return found;
}

#define REAL(result, name, ...)                  \
  static result (*real_##name(void))(__VA_ARGS__) { \
    static void *kept;                           \
    return (result(*)(__VA_ARGS__))real(&kept, "curl_" #name); \
  }

REAL(int, easy_setopt, void *, int, ...)
REAL(int, easy_getinfo, void *, int, ...)
REAL(int, easy_perform, void *)
REAL(void, easy_cleanup, void *)
REAL(void, easy_reset, void *)
REAL(void *, easy_duphandle, void *)
REAL(const char *, easy_strerror, int)
REAL(int, multi_add_handle, void *, void *)
REAL(int, multi_remove_handle, void *, void *)
REAL(struct message *, multi_info_read, void *, int *)
REAL(int, url_get, void *, int, char **, unsigned)
REAL(void, free, void *)

/* Where libcurl is in memory. */
static uintptr_t curl_from, curl_to;

static int look_at(struct dl_phdr_info *info, size_t size, void *function) {
  (void)size;
  uintptr_t from = UINTPTR_MAX, to = 0;
  for (int i = 0; i < info->dlpi_phnum; i++) {
    if (info->dlpi_phdr[i].p_type != PT_LOAD) continue;
    uintptr_t start = info->dlpi_addr + info->dlpi_phdr[i].p_vaddr;
    if (start < from) from = start;
    if (start + info->dlpi_phdr[i].p_memsz > to) to = start + info->dlpi_phdr[i].p_memsz;
  }
  uintptr_t place = (uintptr_t)function;
  if (place < from || place >= to) return 0;
  curl_from = from;
  __atomic_store_n(&curl_to, to, __ATOMIC_RELEASE);
  return 1;
}

/* Depending on how it was built, libcurl goes through us to call its own functions. Those are none of the app's. */
static bool is_curl(void *caller) {
  if (!__atomic_load_n(&curl_to, __ATOMIC_ACQUIRE)) dl_iterate_phdr(look_at, (void *)real_easy_perform());
  return (uintptr_t)caller >= curl_from && (uintptr_t)caller < curl_to;
}

#define CALLER __builtin_return_address(0)

/* ------------------------------------------------------------------------- */
/* Taking turns                                                              */
/* ------------------------------------------------------------------------- */

static int port;
static const char *token;
static size_t body_limit = 256 * 1024;

static int turn;
static pid_t owner;
/* A signal handler of the app may call libcurl while this thread is in here. */
static __thread bool inside;

static void after_fork(void);

/* Returns false if somebody holds it for too long. Then the message is lost, and not the time of the app. */
static bool enter(int *cancel) {
  if (inside) return false;
  pid_t pid = getpid();
  if (__atomic_load_n(&owner, __ATOMIC_ACQUIRE) != pid) {
    /* Forked. A thread that is only in the parent may have had the turn. */
    __atomic_store_n(&turn, 0, __ATOMIC_RELEASE);
    after_fork();
    __atomic_store_n(&owner, pid, __ATOMIC_RELEASE);
  }
  pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, cancel);
  inside = true;
  double till = 0;
  while (__atomic_exchange_n(&turn, 1, __ATOMIC_ACQUIRE)) {
    if (!till) till = now() + PATIENCE + 100;
    else if (now() > till) {
      inside = false;
      pthread_setcancelstate(*cancel, NULL);
      return false;
    }
    wait_ms(0.2);
  }
  return true;
}

static void leave(int cancel) {
  __atomic_store_n(&turn, 0, __ATOMIC_RELEASE);
  inside = false;
  pthread_setcancelstate(cancel, NULL);
}

/* ------------------------------------------------------------------------- */
/* Mock rules                                                                */
/* ------------------------------------------------------------------------- */

struct rule {
  char *id, *method, *url, *fail;
  bool enabled, exact, answers;
  double delay;
};

static struct rule *rules;
static size_t rule_count;

static void drop_rule(struct rule *rule) {
  free(rule->id);
  free(rule->method);
  free(rule->url);
  free(rule->fail);
}

static void drop_rules(void) {
  for (size_t i = 0; i < rule_count; i++) drop_rule(&rules[i]);
  free(rules);
  rules = NULL;
  rule_count = 0;
}

/* JSON as the collector writes it: in one line, and valid. */
static void skip_space(const char **at) { *at += strspn(*at, " \t\r\n"); }

static unsigned hex4(const char *at) {
  char digits[5] = {0};
  memcpy(digits, at, strnlen(at, 4));
  return (unsigned)strtoul(digits, NULL, 16);
}

static void add_sign(struct text *text, unsigned sign) {
  char out[4];
  if (sign < 0x80) out[0] = (char)sign, add(text, out, 1);
  else if (sign < 0x800) out[0] = (char)(0xc0 | sign >> 6), out[1] = (char)(0x80 | (sign & 63)), add(text, out, 2);
  else if (sign < 0x10000) {
    out[0] = (char)(0xe0 | sign >> 12), out[1] = (char)(0x80 | (sign >> 6 & 63)), out[2] = (char)(0x80 | (sign & 63));
    add(text, out, 3);
  } else {
    out[0] = (char)(0xf0 | sign >> 18), out[1] = (char)(0x80 | (sign >> 12 & 63));
    out[2] = (char)(0x80 | (sign >> 6 & 63)), out[3] = (char)(0x80 | (sign & 63));
    add(text, out, 4);
  }
}

/* Returns NULL if there is no string. */
static char *read_string(const char **at) {
  skip_space(at);
  if (**at != '"') return NULL;
  struct text text = {0};
  add(&text, "", 0);
  const char *c = *at + 1;
  while (*c && *c != '"') {
    if (*c != '\\') {
      size_t plain = strcspn(c, "\"\\");
      add(&text, c, plain);
      c += plain;
      continue;
    }
    c++;
    static const char names[] = "bfnrt", signs[] = "\b\f\n\r\t";
    const char *name = *c ? strchr(names, *c) : NULL;
    if (*c == 'u' && strnlen(c, 5) == 5) {
      unsigned sign = hex4(c + 1);
      c += 5;
      if (sign >= 0xd800 && sign < 0xdc00 && c[0] == '\\' && c[1] == 'u' && strnlen(c, 6) == 6) {
        sign = 0x10000 + ((sign - 0xd800) << 10) + (hex4(c + 2) - 0xdc00);
        c += 6;
      }
      add_sign(&text, sign);
    } else if (*c) {
      add(&text, name ? &signs[name - names] : c, 1);
      c++;
    }
  }
  *at = *c ? c + 1 : c;
  return text.at;
}

static void skip_value(const char **at) {
  int depth = 0;
  do {
    skip_space(at);
    char c = **at;
    if (!c) return;
    if (c == '"') free(read_string(at));
    else if (c == '{' || c == '[') depth++, ++*at;
    else if (c == '}' || c == ']') depth--, ++*at;
    else if (c == ',' || c == ':') ++*at;
    else *at += strcspn(*at, ",:]}\" \t\r\n");
  } while (depth > 0);
}

static void read_rule(const char **at, struct rule *rule) {
  ++*at;
  for (;;) {
    skip_space(at);
    if (**at == ',') ++*at;
    char *name = read_string(at);
    if (!name) break;
    skip_space(at);
    if (**at == ':') ++*at;
    skip_space(at);
    char **words = !strcmp(name, "id") ? &rule->id : !strcmp(name, "method") ? &rule->method : !strcmp(name, "url") ? &rule->url : !strcmp(name, "fail") ? &rule->fail : NULL;
    if (words && **at == '"') {
      free(*words);
      *words = read_string(at);
    } else {
      if (!strcmp(name, "enabled")) rule->enabled = **at == 't';
      else if (!strcmp(name, "exact")) rule->exact = **at == 't';
      else if (!strcmp(name, "response")) rule->answers = **at == '{';
      else if (!strcmp(name, "delayMs")) rule->delay = strtod(*at, NULL);
      skip_value(at);
    }
    free(name);
  }
  skip_space(at);
  if (**at == '}') ++*at;
}

static void read_rules(const char *line) {
  drop_rules();
  for (line++;;) {
    skip_space(&line);
    if (*line == ',') line++, skip_space(&line);
    if (*line != '{') return;
    struct rule *more = realloc(rules, (rule_count + 1) * sizeof *rules);
    if (!more) return;
    rules = more;
    rules[rule_count] = (struct rule){0};
    read_rule(&line, &rules[rule_count++]);
  }
}

/* `*` is for anything, so that what is between two of them can be looked for from left to right. */
static bool fits(const char *pattern, const char *url) {
  if (!strchr(pattern, '*')) return strcasestr(url, pattern) != NULL;
  for (bool first = true;; first = false) {
    size_t size = strcspn(pattern, "*");
    if (!pattern[size]) return strlen(url) >= size && !strcasecmp(url + strlen(url) - size, pattern);
    if (first) {
      if (strncasecmp(url, pattern, size)) return false;
    } else {
      while (*url && strncasecmp(url, pattern, size)) url++;
      if (strncasecmp(url, pattern, size)) return false;
    }
    url += size;
    pattern += size + 1;
  }
}

static struct rule *rule_for(const char *method, const char *url) {
  for (size_t i = 0; i < rule_count; i++) {
    struct rule *rule = &rules[i];
    if (!rule->enabled || !rule->id || !rule->url || !*rule->url) continue;
    if (rule->method && *rule->method && strcasecmp(rule->method, method)) continue;
    if (rule->exact ? !strcmp(rule->url, url) : fits(rule->url, url)) return rule;
  }
  return NULL;
}

/* ------------------------------------------------------------------------- */
/* The connection to the collector                                           */
/* ------------------------------------------------------------------------- */

static int link_fd = -1;
/* What the system knows it by. A program may close all files, and the next one it opens gets the number of ours. */
static dev_t link_device;
static ino_t link_file;
/* Whether the first list of rules has come. Only the collector sends one, and nobody else is told anything. */
static bool known, told_user;
static double wait_until, retry = RETRY, retry_at;
static struct text unsent, received;
static size_t sent_already;

static bool connected(void) {
  struct stat file;
  if (link_fd < 0) return false;
  if (!fstat(link_fd, &file) && file.st_dev == link_device && file.st_ino == link_file) return true;
  link_fd = -1;
  known = false;
  return false;
}

static void discard(void) {
  drop(&unsent);
  sent_already = 0;
}

static void disconnect(void) {
  if (connected()) close(link_fd);
  link_fd = -1;
  drop_rules(); /* nobody is there who could answer for them */
  if (known) retry = RETRY;
  retry_at = now() + retry;
  retry = retry * 2 > MAX_RETRY ? MAX_RETRY : retry * 2;
  known = false;
  drop(&received);
  discard();
}

/* In a forked process: the connection is the one of its parent. */
static void after_fork(void) {
  if (connected()) close(link_fd);
  link_fd = -1;
  known = false;
  retry_at = 0;
  drop(&received);
  discard();
}

static bool wait_for(int fd, short what, double ms) {
  double till = now() + ms;
  for (;;) {
    struct pollfd file = {fd, what, 0};
    double left = till - now();
    int found = poll(&file, 1, left > 0 ? (int)(left + 0.999) : 0);
    if (found > 0) return true;
    if (found == 0 || errno != EINTR) return false;
  }
}

/* A connection to the collector, or -1 if nobody takes it. */
static int dial(void) {
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons((uint16_t)port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  if (connect(fd, (struct sockaddr *)&address, sizeof address)) {
    int error = 0;
    socklen_t size = sizeof error;
    if (errno != EINPROGRESS || !wait_for(fd, POLLOUT, DIAL_PATIENCE) || getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) || error) {
      close(fd);
      return -1;
    }
  }
  return fd;
}

/* Whether the collector still answers. */
static bool is_there(void) {
  int fd = dial();
  if (fd >= 0) close(fd);
  return fd >= 0;
}

static bool link_up(void) {
  if (connected()) return true;
  if (now() < retry_at) return false;
  link_fd = dial();
  if (link_fd >= 0) {
    /* Out of the way of programs that count on a number. */
    int high = fcntl(link_fd, F_DUPFD_CLOEXEC, 200);
    if (high >= 0) {
      close(link_fd);
      link_fd = high;
    }
    struct stat file;
    char head[512];
    int size = snprintf(head, sizeof head,
      "POST /ingest HTTP/1.1\r\nhost: 127.0.0.1:%d\r\ncontent-type: application/x-ndjson\r\nx-netbridge-token: %s\r\n"
      "x-netbridge-live: 1\r\nx-netbridge-agent: c\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n", port, token);
    int on = 1;
    setsockopt(link_fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
    if (size < (int)sizeof head && !fstat(link_fd, &file) && send(link_fd, head, (size_t)size, MSG_NOSIGNAL) == size) {
      link_device = file.st_dev;
      link_file = file.st_ino;
      wait_until = now() + PATIENCE;
      return true;
    }
    close(link_fd);
    link_fd = -1;
  }
  disconnect();
  return false;
}

/* Take in what the collector sent. Returns 1 if that was a list of rules, 0 if there is nothing, and -1 if it is gone. */
static int take_in(void) {
  char data[16 * 1024];
  ssize_t size = recv(link_fd, data, sizeof data, MSG_DONTWAIT);
  if (size < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) return 0;
  if (size <= 0) return -1;
  add(&received, data, (size_t)size);
  if (received.broken) return -1;
  int found = 0;
  char *line = received.at, *end;
  while ((end = memchr(line, '\n', received.size - (size_t)(line - received.at)))) {
    *end = 0;
    if (*line == '[') {
      read_rules(line);
      found = 1;
    } else if (starts(line, "HTTP/") && !strstr(line, " 200 ")) return -1; /* that is not the collector */
    line = end + 1;
  }
  size_t left = received.size - (size_t)(line - received.at);
  memmove(received.at, line, left + 1);
  received.size = left;
  return found;
}

static double patience(void) {
  double left = wait_until - now();
  return left > 0 ? left : 0;
}

/* Whether this process is the program `curl`, of which a script may start hundreds. */
static bool is_curl_program;

/* Wait for the first list of rules, if it hasn't come yet. Returns false if it doesn't in time. */
static bool meet(double ms) {
  if (known) return true;
  double till = now() + ms;
  for (;;) {
    int news = take_in();
    if (news < 0) {
      disconnect();
      return false;
    }
    if (news > 0) break;
    double left = till - now();
    if (left <= 0 || !wait_for(link_fd, POLLIN, left)) return false;
  }
  known = true;
  const char *quiet = getenv("NETBRIDGE_QUIET");
  if (!told_user && !is_curl_program && !(quiet && !strcmp(quiet, "1")) && isatty(2)) {
    char line[128];
    int size = snprintf(line, sizeof line, "[netbridge] capturing HTTP in pid %d \xe2\x86\x92 http://localhost:%d\n", (int)getpid(), port);
    ssize_t done = write(2, line, (size_t)size);
    (void)done;
  }
  told_user = true;
  return true;
}

/* Write what the system takes, and wait `ms` at most if it can't take all of it. */
static void flush(double ms) {
  if (!unsent.size) return;
  if (!connected() && !link_up()) {
    discard();
    return;
  }
  if (!meet(ms)) return;
  double till = now() + ms;
  while (sent_already < unsent.size) {
    ssize_t size = send(link_fd, unsent.at + sent_already, unsent.size - sent_already, MSG_NOSIGNAL | MSG_DONTWAIT);
    if (size > 0) sent_already += (size_t)size;
    else if (errno == EAGAIN || errno == EWOULDBLOCK) {
      double left = till - now();
      if (left <= 0 || !wait_for(link_fd, POLLOUT, left)) return;
    } else if (errno != EINTR) {
      disconnect();
      return;
    }
  }
  unsent.size = sent_already = 0;
  if (unsent.room > 1024 * 1024) drop(&unsent);
}

/* The newest rules, for a call that is about to be made. */
static void refresh_rules(void) {
  if (!connected() && !link_up()) return;
  if (!meet(patience())) return;
  int news;
  while ((news = take_in()) > 0) continue;
  if (news < 0) disconnect();
}

/* Tell the collector something, in one line of JSON. */
static void tell(struct text *line) {
  size_t waiting = unsent.size - sent_already;
  if (!line->broken && waiting <= 2 * MAX_UNSENT) {
    /* What was written needs no room anymore. */
    if (sent_already > unsent.size / 2) {
      memmove(unsent.at, unsent.at + sent_already, waiting);
      unsent.size = waiting;
      sent_already = 0;
    }
    sayf(&unsent, "%zx\r\n", line->size + 1);
    add(&unsent, line->at, line->size);
    say(&unsent, "\n\r\n");
    if (unsent.broken) disconnect();
  }
  drop(line);
  flush(0);
}

/* ------------------------------------------------------------------------- */
/* The line of a script                                                      */
/* ------------------------------------------------------------------------- */

static char *read_file(const char *path, size_t limit, size_t *size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY);
  if (fd < 0) return NULL;
  struct stat file;
  struct text text = {0};
  char data[8192];
  ssize_t got = 0;
  if (!fstat(fd, &file) && S_ISREG(file.st_mode)) {
    while (text.size <= limit && (got = read(fd, data, sizeof data)) > 0) add(&text, data, (size_t)got);
  }
  close(fd);
  if (text.broken || text.size > limit || !text.size) drop(&text);
  *size = text.size;
  return text.at;
}

/* The arguments of a process, each ended by a zero. */
static char *arguments_of(pid_t pid, size_t *size) {
  char path[64];
  snprintf(path, sizeof path, "/proc/%d/cmdline", (int)pid);
  return read_file(path, 1024 * 1024, size);
}

static const char *next_argument(const char *at, const char *end) {
  at += strlen(at) + 1;
  return at < end ? at : NULL;
}

static pid_t parent_of(pid_t pid) {
  char path[64];
  size_t size;
  snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
  char *stat = read_file(path, 4096, &size);
  char *end = stat ? strrchr(stat, ')') : NULL; /* the name in front of it can have anything in it */
  int parent = 0;
  if (!end || sscanf(end + 1, " %*c %d", &parent) != 1) parent = 0;
  free(stat);
  return parent;
}

/* The full path of a script by the name that its shell was given. It may have gone to another folder since. */
static bool find_script(pid_t pid, const char *name, char *path, size_t room) {
  const char *base = strrchr(name, '/') ? strrchr(name, '/') + 1 : name;
  char link[128];
  /* Bash and dash keep the script open by these numbers. */
  static const int numbers[] = {255, 10};
  for (int i = 0; i < 2; i++) {
    snprintf(link, sizeof link, "/proc/%d/fd/%d", (int)pid, numbers[i]);
    ssize_t size = readlink(link, path, room - 1);
    if (size <= 0) continue;
    path[size] = 0;
    const char *slash = strrchr(path, '/');
    if (slash && !strcmp(slash + 1, base) && !access(path, R_OK)) return true;
  }
  char folder[1024] = "";
  if (*name == '/') return snprintf(path, room, "%s", name) < (int)room && !access(path, R_OK);
  snprintf(link, sizeof link, "/proc/%d/cwd", (int)pid);
  ssize_t size = readlink(link, folder, sizeof folder - 1);
  folder[size > 0 ? size : 0] = 0;
  const char *folders[] = {folder, getenv("NETBRIDGE_CWD")};
  while (starts(name, "./")) name += 2;
  for (int i = 0; i < 2; i++) {
    if (!folders[i] || !*folders[i]) continue;
    if (snprintf(path, room, "%s/%s", folders[i], name) < (int)room && !access(path, R_OK)) return true;
  }
  return false;
}

static bool in_word(char c) { return c == '_' || c == '-' || c == '.' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }

/* The word `curl` in a command. */
static const char *find_curl(const char *text) {
  for (const char *at = text; (at = strstr(at, "curl")); at += 4) {
    if ((at == text || !in_word(at[-1])) && !in_word(at[4])) return at;
  }
  return NULL;
}

/*
 * How well a command, from the word `curl` on, goes with our arguments. Each
 * piece of it that is there as it is counts for it or against it. What comes
 * from a variable or another command isn't known.
 */
static long likeness(const char *at, const char *arguments, size_t size) {
  long all = 0;
  char quoted = 0;
  for (at += 4; *at;) {
    if (*at == '\'' || *at == '"') {
      if (!quoted) quoted = *at;
      else if (quoted == *at) quoted = 0;
      at++;
    } else if (*at == '$' && at[1] == '(' && quoted != '\'') {
      int depth = 0;
      for (at++; *at; at++) {
        depth += *at == '(' ? 1 : *at == ')' ? -1 : 0;
        if (!depth) break;
      }
      if (*at) at++;
    } else if (*at == '`' && quoted != '\'') {
      at += 1 + strcspn(at + 1, "`");
      if (*at) at++;
    } else if (*at == '$' && quoted != '\'') {
      at++;
      if (*at == '{') at += strcspn(at, "}") + (strchr(at, '}') != NULL);
      else if (*at && strchr("@*#?$!-", *at)) at++;
      else at += strspn(at, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_");
    } else if (!quoted && strchr(";|&()<>", *at)) break;
    else if (strchr(" \t\n\\,[]", *at)) at++;
    else {
      size_t piece = strcspn(at, quoted == '\'' ? "'\" \t\n\\,[]" : quoted ? "'\" \t\n\\,[]$`" : "'\" \t\n\\,[]$`;|&()<>");
      if (piece > 1) all += memmem(arguments, size, at, piece) ? (long)piece : -(long)piece;
      at += piece ? piece : 1;
    }
  }
  return all;
}

/*
 * The line of the `curl` in a script that has these arguments. A shell doesn't
 * tell which one it is at. So this is the one that goes best with them. 0: that
 * is so for two of them. -1: there is none.
 */
static int find_line(char *script, const char *arguments, size_t size) {
  long best = 0;
  int found = -1, number = 1;
  for (char *at = script; at && *at;) {
    /* A command goes on in the next line behind a backslash. */
    char *stop = strchr(at, '\n');
    while (stop && stop > at && stop[-1] == '\\') stop = strchr(stop + 1, '\n');
    if (stop) *stop = 0;
    const char *curl = at[strspn(at, " \t")] == '#' ? NULL : find_curl(at);
    for (; curl; curl = find_curl(curl + 4)) {
      long like = likeness(curl, arguments, size);
      int line = number;
      for (const char *c = at; c < curl; c++) line += *c == '\n';
      if (found < 0 || like > best) {
        best = like;
        found = line;
      } else if (like == best && line != found) found = 0;
    }
    for (const char *c = at; *c; c++) number += *c == '\n';
    number++;
    at = stop ? stop + 1 : NULL;
  }
  return found;
}

/* The script that has started this `curl`, as it goes into a message. Found once. */
static char *script_line;

static void find_caller(void) {
  static bool done;
  if (done) return;
  done = true;
  size_t own_size;
  char *own = arguments_of(getpid(), &own_size);
  if (!own) return;
  pid_t pid = getppid();
  for (int i = 0; i < 6 && pid > 1 && !script_line; i++, pid = parent_of(pid)) {
    size_t size;
    char *arguments = arguments_of(pid, &size);
    if (!arguments) break;
    const char *end = arguments + size, *one = arguments;
    /* Options may come first. Behind `-c` there is no file. */
    for (int n = 0; n < 4 && (one = next_argument(one, end)) && strcmp(one, "-c"); n++) {
      char path[4096];
      if (!*one || *one == '-' || !find_script(pid, one, path, sizeof path)) continue;
      size_t length;
      char *script = read_file(path, 1024 * 1024, &length);
      int line = script && !memchr(script, 0, length) ? find_line(script, own, own_size) : -1;
      free(script);
      if (line < 0) continue;
      struct text text = {0};
      say(&text, "{\"file\":");
      quote_words(&text, path);
      if (line > 0) sayf(&text, ",\"line\":%d", line);
      say(&text, "}");
      script_line = text.at;
      break;
    }
    free(arguments);
  }
  free(own);
}

/* ------------------------------------------------------------------------- */
/* A call                                                                    */
/* ------------------------------------------------------------------------- */

/* Takes the sizes out of a body that comes in chunks. Newer versions of libcurl have done that already. */
struct chunks {
  bool on, begun, trailer, over;
  /* Whether bytes of a chunk come next, and how many. */
  bool open;
  unsigned long long left;
  char line[64];
  size_t size;
};

enum { WAITING, BODY, OVER };

/* One request and the response to it. */
struct call {
  char id[40];
  char method[32];
  char *url;
  int at;
  bool started, request_out;
  double began, since_1970, told_at;
  /* For each side the bytes that may still be passed on, and those that are only counted but not told yet. */
  size_t room[2], counted[2];
  struct text request_head, response_head;
  struct chunks request_chunks, response_chunks;
  char *mocked;
  const char *action;
};

enum { REQUEST, RESPONSE };

/* What we know of a handle: the options that matter in here, as the app has set them. */
struct handle {
  void *easy;
  struct handle *next;
  char *url, *custom, *proxy, *pre_proxy, *interface, *unix_path, *abstract, *target, *sigv4, *protocols_str, *scheme;
  void *curlu, *connect_to, *debug_data, *error_buffer, *write_data, *header_data;
  debug_fn debug;
  write_fn write, write_header;
  FILE *errors;
  const char *verb;
  long port, http_version, local_port, protocols, haproxy, timeout;
  bool verbose, follows, has_protocols;

  /* The transfer under way. */
  bool active, tunnel, refused, answered_by_us, waited, late, guarded;
  double delay, deadline;
  char *fail, *origin;
  struct call call;
  /* What the call was for that a rule has sent elsewhere, until the next one. */
  char *shown, *redirect;
  void *caller;
};

static void open_line(struct call *call, struct text *line, const char *phase, double at) {
  call->told_at = at ? at : now();
  sayf(line, "{\"id\":\"%s\",\"phase\":\"%s\",\"ts\":%.3f", call->id, phase, call->since_1970 + call->told_at);
}

static void close_line(struct text *line) {
  say(line, "}");
  tell(line);
}

static void begin_call(struct call *call, const char *method, char *url, double began) {
  *call = (struct call){.url = url, .began = began, .room = {body_limit, body_limit}};
  snprintf(call->method, sizeof call->method, "%s", method);
  call->since_1970 = clock_ms(CLOCK_REALTIME) - now();
  uint64_t random = 0;
  if (getrandom(&random, sizeof random, GRND_NONBLOCK) != sizeof random) {
    static uint64_t count;
    random = (uint64_t)(call->since_1970 * 1000) ^ (uintptr_t)call ^ ++count << 48;
  }
  snprintf(call->id, sizeof call->id, "%d-%016llx", (int)getpid(), (unsigned long long)random);
}

static void end_call(struct call *call) {
  free(call->url);
  free(call->mocked);
  drop(&call->request_head);
  drop(&call->response_head);
  *call = (struct call){.at = OVER};
}

/* The headers in a block, which starts with the line of the request or the status. */
static void add_headers(struct handle *handle, struct text *line, const char *head, const char *end, bool is_request) {
  say(line, ",\"headers\":[");
  bool first = true;
  const char *at = memchr(head, '\n', (size_t)(end - head));
  while (at && ++at < end) {
    const char *stop = memchr(at, '\n', (size_t)(end - at));
    const char *last = stop ? stop : end, *colon = memchr(at + (*at == ':'), ':', (size_t)(last - at - (*at == ':')));
    if (colon) {
      const char *value = colon + 1;
      while (value < last && (*value == ' ' || *value == '\t')) value++;
      while (last > value && (last[-1] == '\r' || last[-1] == ' ')) last--;
      size_t name = (size_t)(colon - at), size = (size_t)(last - value);
      /* A call that the collector answers has its address in there. */
      char own[32];
      int own_size = snprintf(own, sizeof own, "127.0.0.1:%d", port);
      if (is_request && handle->answered_by_us && handle->origin && name == 4 && !strncasecmp(at, "host", 4) && size == (size_t)own_size && !memcmp(value, own, size)) {
        value = strstr(handle->origin, "://") + 3;
        size = strlen(value);
      }
      say(line, first ? "[" : ",[");
      quote(line, at, name);
      say(line, ",");
      quote(line, value, size);
      say(line, "]");
      first = false;
    }
    at = stop;
  }
  say(line, "]");
}

/* Where the app has made the call: the function, if the program tells its name. */
static void add_stack(struct handle *handle, struct text *line) {
  say(line, ",\"stack\":[");
  Dl_info info;
  if (is_curl_program) {
    find_caller();
    if (script_line) say(line, script_line);
  } else if (handle->caller && dladdr(handle->caller, &info) && info.dli_fname) {
    char path[4096];
    /* For the program itself that is the name it was started by. */
    char *full = realpath(strchr(info.dli_fname, '/') ? info.dli_fname : "/proc/self/exe", path);
    say(line, "{\"file\":");
    quote_words(line, full ? full : info.dli_fname);
    if (info.dli_sname) {
      say(line, ",\"name\":");
      quote_words(line, info.dli_sname);
    }
    say(line, "}");
  }
  say(line, "]");
}

/* `head`: the request as it goes out, if it does. */
static void start(struct handle *handle, const char *head, const char *end) {
  struct call *call = &handle->call;
  if (call->started) return;
  call->started = true;
  struct text line = {0};
  open_line(call, &line, "start", call->began);
  sayf(&line, ",\"pid\":%d,\"method\":", (int)getpid());
  quote_words(&line, call->method);
  say(&line, ",\"url\":");
  quote_words(&line, call->url);
  if (head) {
    add_headers(handle, &line, head, end, true);
    const char *stop = memchr(head, '\n', (size_t)(end - head));
    const char *version = stop ? memmem(head, (size_t)(stop - head), " HTTP/", 6) : NULL;
    if (version && (version[6] == '2' || version[6] == '3')) say(&line, ",\"http2\":true");
  }
  add_stack(handle, &line);
  if (call->mocked) {
    say(&line, ",\"mocked\":");
    quote_words(&line, call->mocked);
    sayf(&line, ",\"mockAction\":\"%s\"", call->action);
  }
  close_line(&line);
}

static void piece(struct call *call, int side, const char *data, size_t size) {
  if (!size || !call->started || call->at == OVER) return;
  size_t part = size < call->room[side] ? size : call->room[side];
  /* A collector that is too slow only gets to know how much there was. */
  if (unsent.size - sent_already > MAX_UNSENT) part = 0;
  call->room[side] -= part;
  size += call->counted[side];
  if (!part && now() - call->told_at < COUNT_EVERY) {
    call->counted[side] = size;
    return;
  }
  call->counted[side] = 0;
  struct text line = {0};
  open_line(call, &line, side == REQUEST ? "request" : "body", 0);
  if (part) {
    say(&line, ",\"body\":\"");
    base64(&line, (const unsigned char *)data, part);
    say(&line, "\"");
  }
  if (size > part) sayf(&line, ",\"size\":%zu", size);
  close_line(&line);
}

/* The status and the headers are in, or those that libcurl has looked at. */
static void answered(struct handle *handle, const char *end) {
  struct call *call = &handle->call;
  const char *head = call->response_head.at, *at = head + strcspn(head, " \r\n");
  int status = atoi(at);
  if (!starts(head, "HTTP") || status < 200) return;
  struct text line = {0};
  start(handle, NULL, NULL);
  open_line(call, &line, "response", 0);
  at += strspn(at, " ");
  at += strspn(at, "0123456789");
  at += strspn(at, " ");
  sayf(&line, ",\"status\":%d,\"statusText\":", status);
  quote(&line, at, strcspn(at, "\r\n"));
  if (starts(head, "HTTP/2") || starts(head, "HTTP/3")) say(&line, ",\"http2\":true");
  add_headers(handle, &line, head, end, false);
  close_line(&line);
  call->at = BODY;
}

/* The last message. `error`: why there is no whole response. */
static void finish(struct handle *handle, const char *error, bool cancelled) {
  struct call *call = &handle->call;
  if (call->at == OVER) return;
  /* With `curl --fail` it gives up as soon as it has read the status. */
  if (error && call->at == WAITING && call->response_head.size && !call->response_head.broken) answered(handle, call->response_head.at + call->response_head.size);
  if (!error && call->at == WAITING) error = "closed before a response came";
  start(handle, NULL, NULL);
  struct text line = {0};
  if (call->counted[REQUEST]) {
    open_line(call, &line, "request", 0);
    sayf(&line, ",\"size\":%zu", call->counted[REQUEST]);
    close_line(&line);
  }
  open_line(call, &line, error ? "error" : "end", 0);
  if (call->counted[RESPONSE]) sayf(&line, ",\"size\":%zu", call->counted[RESPONSE]);
  if (cancelled) say(&line, ",\"cancelled\":true");
  if (error) {
    say(&line, ",\"error\":");
    quote_words(&line, error);
  }
  close_line(&line);
  end_call(call);
}

/* Whether a header block says that its body comes in chunks. */
static bool is_chunked(const char *head, const char *end) {
  static const char name[] = "\ntransfer-encoding:";
  size_t size = sizeof name - 1;
  for (const char *at = head; at + size < end; at++) {
    if (*at != '\n' || strncasecmp(at, name, size)) continue;
    const char *stop = memchr(at + size, '\n', (size_t)(end - at) - size);
    for (at += size; at + 7 <= (stop ? stop : end); at++) {
      if (!strncasecmp(at, "chunked", 7)) return true;
    }
    return false;
  }
  return false;
}

static void body(struct call *call, int side, struct chunks *chunks, const char *data, size_t size) {
  if (chunks->on && !chunks->begun && size) {
    chunks->begun = true;
    /* A size, and the end of the line. Otherwise the sizes are out already. */
    size_t digits = 0;
    while (digits < size && digits < 16 && strchr("0123456789abcdefABCDEF", data[digits]) && data[digits]) digits++;
    if (!digits || (digits < size && data[digits] != ';' && data[digits] != ' ' && data[digits] != '\r' && data[digits] != '\n')) chunks->on = false;
    if (digits + 1 < size && data[digits] == '\r' && data[digits + 1] != '\n') chunks->on = false;
  }
  if (!chunks->on) {
    piece(call, side, data, size);
    return;
  }
  const char *end = data + size;
  while (data < end && !chunks->over) {
    if (chunks->open && chunks->left) {
      size_t part = (size_t)(end - data) < chunks->left ? (size_t)(end - data) : (size_t)chunks->left;
      piece(call, side, data, part);
      data += part;
      chunks->left -= part;
      continue;
    }
    char c = *data++;
    if (c != '\n') {
      if (c != '\r' && chunks->size < sizeof chunks->line - 1) chunks->line[chunks->size++] = c;
      continue;
    }
    chunks->line[chunks->size] = 0;
    if (chunks->open) chunks->open = false; /* the end of the line that closes a chunk */
    else if (chunks->trailer) chunks->over = !chunks->size;
    else {
      chunks->left = strtoull(chunks->line, NULL, 16);
      chunks->open = chunks->left > 0;
      chunks->trailer = !chunks->open;
    }
    chunks->size = 0;
  }
}

/* Where a header block ends that is all there, or NULL. */
static const char *end_of_head(struct text *head) {
  if (head->broken || !head->size) return NULL;
  const char *end = memmem(head->at, head->size, "\n\r\n", 3);
  if (end) return end + 3;
  end = memmem(head->at, head->size, "\n\n", 2);
  return end ? end + 2 : NULL;
}

/* ------------------------------------------------------------------------- */
/* URLs                                                                      */
/* ------------------------------------------------------------------------- */

/* Whether that is netbridge itself. An app may read the list of its calls, or change the mock rules. */
static bool is_own(const char *url) {
  char start[64];
  static const char *const hosts[] = {"127.0.0.1", "localhost"};
  for (int i = 0; i < 2; i++) {
    snprintf(start, sizeof start, "http://%s:%d/", hosts[i], port);
    if (!strncasecmp(url, start, strlen(start))) return true;
  }
  return false;
}

/* A URL without the name and the password that may be in it. NULL if it isn't one of HTTP. */
static char *shown_url(const struct handle *handle, const char *url) {
  if (!url || !*url) return NULL;
  struct text text = {0};
  const char *rest = strstr(url, "://");
  size_t first = strcspn(url, "/?#");
  if (rest && (size_t)(rest - url) < first) rest += 3;
  else {
    sayf(&text, "%.20s://", handle->scheme ? handle->scheme : "http");
    rest = url;
  }
  add(&text, url, (size_t)(rest - url));
  size_t host = strcspn(rest, "/?#");
  const char *at = memrchr(rest, '@', host);
  if (at) {
    host -= (size_t)(at + 1 - rest);
    rest = at + 1;
  }
  if (handle->unix_path || handle->abstract) sayf(&text, "unix:%.300s:", handle->unix_path ? handle->unix_path : handle->abstract);
  else {
    const char *colon = memrchr(rest, ':', host);
    size_t name = handle->port && colon && !memchr(colon, ']', host - (size_t)(colon - rest)) ? (size_t)(colon - rest) : host;
    add(&text, rest, name);
    if (handle->port) sayf(&text, ":%ld", handle->port);
  }
  rest += host;
  if (*rest != '/') say(&text, "/");
  add(&text, rest, strcspn(rest, "#"));
  if (text.broken || (strncasecmp(text.at, "http://", 7) && strncasecmp(text.at, "https://", 8))) drop(&text);
  return text.at;
}

/* The first part of a URL, up to its path. */
static char *origin_of(const char *url) {
  const char *host = strstr(url, "://");
  return host ? strndup(url, (size_t)(host + 3 - url) + strcspn(host + 3, "/?#")) : NULL;
}

/* ------------------------------------------------------------------------- */
/* What we know of the handles                                               */
/* ------------------------------------------------------------------------- */

#define SLOTS 256
static struct handle *handles[SLOTS];

static struct handle **slot_of(void *easy) { return &handles[((uintptr_t)easy >> 6 ^ (uintptr_t)easy >> 14) % SLOTS]; }

static struct handle *find(void *easy) {
  struct handle *handle = *slot_of(easy);
  while (handle && handle->easy != easy) handle = handle->next;
  return handle;
}

static struct handle *find_or_make(void *easy) {
  struct handle *handle = find(easy);
  if (handle || !easy) return handle;
  handle = calloc(1, sizeof *handle);
  if (!handle) return NULL;
  handle->easy = easy;
  handle->verb = "GET";
  handle->next = *slot_of(easy);
  *slot_of(easy) = handle;
  return handle;
}

#define WORDS(handle) {&(handle)->url, &(handle)->custom, &(handle)->proxy, &(handle)->pre_proxy, &(handle)->interface, &(handle)->unix_path, \
  &(handle)->abstract, &(handle)->target, &(handle)->sigv4, &(handle)->protocols_str, &(handle)->scheme}

/* Everything that is not about the transfer under way. */
static void forget(struct handle *handle) {
  char **words[] = WORDS(handle);
  for (size_t i = 0; i < sizeof words / sizeof *words; i++) {
    free(*words[i]);
    *words[i] = NULL;
  }
  free(handle->shown);
  free(handle->redirect);
  handle->shown = handle->redirect = NULL;
  handle->curlu = handle->connect_to = handle->debug_data = handle->error_buffer = handle->write_data = handle->header_data = NULL;
  handle->debug = NULL;
  handle->write = handle->write_header = NULL;
  handle->errors = NULL;
  handle->verb = "GET";
  handle->port = handle->http_version = handle->local_port = handle->protocols = handle->haproxy = handle->timeout = 0;
  handle->verbose = handle->follows = handle->has_protocols = false;
}

static void forget_all(struct handle *handle) {
  for (struct handle **at = slot_of(handle->easy); *at; at = &(*at)->next) {
    if (*at != handle) continue;
    *at = handle->next;
    break;
  }
  forget(handle);
  end_call(&handle->call);
  free(handle->fail);
  free(handle->origin);
  free(handle);
}

static void note_words(char **words, const void *value) {
  char *copy = copy_of(value);
  free(*words);
  *words = copy;
}

static bool is_noted(int option) {
  switch (option) {
    case OPT_PORT: case OPT_TIMEOUT: case OPT_VERBOSE: case OPT_NOBODY: case OPT_UPLOAD: case OPT_POST: case OPT_FOLLOWLOCATION:
    case OPT_PUT: case OPT_HTTPGET: case OPT_HTTP_VERSION: case OPT_LOCALPORT: case OPT_TIMEOUT_MS: case OPT_PROTOCOLS:
    case OPT_HAPROXYPROTOCOL: case OPT_URL: case OPT_PROXY: case OPT_ERRORBUFFER: case OPT_POSTFIELDS: case OPT_HTTPPOST:
    case OPT_CUSTOMREQUEST: case OPT_STDERR: case OPT_INTERFACE: case OPT_DEBUGDATA: case OPT_COPYPOSTFIELDS:
    case OPT_UNIX_SOCKET_PATH: case OPT_DEFAULT_PROTOCOL: case OPT_CONNECT_TO: case OPT_PRE_PROXY: case OPT_ABSTRACT_UNIX_SOCKET:
    case OPT_REQUEST_TARGET: case OPT_MIMEPOST: case OPT_CURLU: case OPT_AWS_SIGV4: case OPT_PROTOCOLS_STR: case OPT_DEBUGFUNCTION:
    case OPT_WRITEFUNCTION: case OPT_HEADERFUNCTION: case OPT_WRITEDATA: case OPT_HEADERDATA:
      return true;
  }
  return false;
}

/* The app has set an option. */
static void note(struct handle *handle, int option, void *value) {
  long number = (long)value;
  switch (option) {
    case OPT_PORT: handle->port = number; break;
    case OPT_TIMEOUT: handle->timeout = number * 1000; break;
    case OPT_TIMEOUT_MS: handle->timeout = number; break;
    case OPT_VERBOSE: handle->verbose = number != 0; break;
    case OPT_FOLLOWLOCATION: handle->follows = number != 0; break;
    case OPT_HTTP_VERSION: handle->http_version = number; break;
    case OPT_LOCALPORT: handle->local_port = number; break;
    case OPT_PROTOCOLS: handle->protocols = number; handle->has_protocols = true; break;
    case OPT_HAPROXYPROTOCOL: handle->haproxy = number; break;
    /* Each of these says which method it is, as it is in libcurl. */
    case OPT_HTTPGET: if (number) handle->verb = "GET"; break;
    case OPT_NOBODY: if (number) handle->verb = "HEAD"; else if (!strcmp(handle->verb, "HEAD")) handle->verb = "GET"; break;
    case OPT_UPLOAD: case OPT_PUT: handle->verb = number ? "PUT" : "GET"; break;
    case OPT_POST: handle->verb = number ? "POST" : "GET"; break;
    case OPT_POSTFIELDS: case OPT_COPYPOSTFIELDS: case OPT_HTTPPOST: case OPT_MIMEPOST: if (value) handle->verb = "POST"; break;
    case OPT_URL:
      note_words(&handle->url, value);
      if (!handle->active) note_words(&handle->shown, NULL);
      break;
    case OPT_CURLU: handle->curlu = value; break;
    case OPT_CUSTOMREQUEST: note_words(&handle->custom, value); break;
    case OPT_PROXY: note_words(&handle->proxy, value); break;
    case OPT_PRE_PROXY: note_words(&handle->pre_proxy, value); break;
    case OPT_INTERFACE: note_words(&handle->interface, value); break;
    case OPT_UNIX_SOCKET_PATH: note_words(&handle->unix_path, value); note_words(&handle->abstract, NULL); break;
    case OPT_ABSTRACT_UNIX_SOCKET: note_words(&handle->abstract, value); note_words(&handle->unix_path, NULL); break;
    case OPT_REQUEST_TARGET: note_words(&handle->target, value); break;
    case OPT_AWS_SIGV4: note_words(&handle->sigv4, value); break;
    case OPT_PROTOCOLS_STR: note_words(&handle->protocols_str, value); break;
    case OPT_DEFAULT_PROTOCOL: note_words(&handle->scheme, value); break;
    case OPT_CONNECT_TO: handle->connect_to = value; break;
    case OPT_ERRORBUFFER: handle->error_buffer = value; break;
    case OPT_STDERR: handle->errors = value; break;
    case OPT_DEBUGDATA: handle->debug_data = value; break;
    case OPT_WRITEFUNCTION: handle->write = (write_fn)value; break;
    case OPT_HEADERFUNCTION: handle->write_header = (write_fn)value; break;
    case OPT_WRITEDATA: handle->write_data = value; break;
    case OPT_HEADERDATA: handle->header_data = value; break;
    case OPT_DEBUGFUNCTION: handle->debug = (debug_fn)value; break;
  }
}

/* ------------------------------------------------------------------------- */
/* Where a rule sends a call                                                 */
/* ------------------------------------------------------------------------- */

/* A port that belongs to this process, and that nobody listens at. */
static int nobody(void) {
  static int fd = -1, number;
  if (fd >= 0) return number;
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t size = sizeof address;
  fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return 0;
  if (bind(fd, (struct sockaddr *)&address, size) || getsockname(fd, (struct sockaddr *)&address, &size)) {
    close(fd);
    fd = -1;
    return 0;
  }
  return number = ntohs(address.sin_port);
}

#define SET(handle, option, value) real_easy_setopt()((handle)->easy, option, value)

/* Have a transfer go to the collector, or to where nobody is. Returns false if it can't. */
static bool divert(struct handle *handle, const struct rule *rule) {
  struct text url = {0};
  int dead = 0;
  if (rule->fail) {
    if (!(dead = nobody())) return false;
    sayf(&url, "http://127.0.0.1:%d/", dead);
  } else {
    if (!is_there()) return false;
    sayf(&url, "http://127.0.0.1:%d/__mock/", port);
    for (const unsigned char *c = (const unsigned char *)rule->id; *c; c++) {
      if ((*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || strchr("_.~-", *c)) add(&url, (const char *)c, 1);
      else sayf(&url, "%%%02X", *c);
    }
    sayf(&url, "?token=%s", token);
  }
  /* It is stronger than a URL. */
  if (handle->curlu) SET(handle, OPT_CURLU, NULL);
  bool done = !url.broken && !SET(handle, OPT_URL, url.at);
  drop(&url);
  if (!done) return false;
  /* An empty one is stronger than those in http_proxy. */
  SET(handle, OPT_PROXY, "");
  if (handle->pre_proxy) SET(handle, OPT_PRE_PROXY, NULL);
  if (handle->interface) SET(handle, OPT_INTERFACE, NULL);
  if (handle->unix_path) SET(handle, OPT_UNIX_SOCKET_PATH, NULL);
  if (handle->abstract) SET(handle, OPT_ABSTRACT_UNIX_SOCKET, NULL);
  if (handle->target) SET(handle, OPT_REQUEST_TARGET, NULL);
  if (handle->sigv4) SET(handle, OPT_AWS_SIGV4, NULL);
  if (handle->protocols_str) SET(handle, OPT_PROTOCOLS_STR, "http");
  if (handle->has_protocols) SET(handle, OPT_PROTOCOLS, 1L);
  if (handle->connect_to) SET(handle, OPT_CONNECT_TO, NULL);
  if (handle->port) SET(handle, OPT_PORT, 0L);
  if (handle->local_port) SET(handle, OPT_LOCALPORT, 0L);
  if (handle->haproxy) SET(handle, OPT_HAPROXYPROTOCOL, 0L);
  if (handle->http_version) SET(handle, OPT_HTTP_VERSION, 2L); /* 1.1 */
  if (handle->follows) SET(handle, OPT_FOLLOWLOCATION, 0L);
  return true;
}

/* All of that back to what the app has set. */
static void undo(struct handle *handle) {
  SET(handle, OPT_URL, handle->url);
  if (handle->curlu) SET(handle, OPT_CURLU, handle->curlu);
  SET(handle, OPT_PROXY, handle->proxy);
  if (handle->pre_proxy) SET(handle, OPT_PRE_PROXY, handle->pre_proxy);
  if (handle->interface) SET(handle, OPT_INTERFACE, handle->interface);
  if (handle->unix_path) SET(handle, OPT_UNIX_SOCKET_PATH, handle->unix_path);
  if (handle->abstract) SET(handle, OPT_ABSTRACT_UNIX_SOCKET, handle->abstract);
  if (handle->target) SET(handle, OPT_REQUEST_TARGET, handle->target);
  if (handle->sigv4) SET(handle, OPT_AWS_SIGV4, handle->sigv4);
  if (handle->has_protocols) SET(handle, OPT_PROTOCOLS, handle->protocols);
  if (handle->protocols_str) SET(handle, OPT_PROTOCOLS_STR, handle->protocols_str);
  if (handle->connect_to) SET(handle, OPT_CONNECT_TO, handle->connect_to);
  if (handle->port) SET(handle, OPT_PORT, handle->port);
  if (handle->local_port) SET(handle, OPT_LOCALPORT, handle->local_port);
  if (handle->haproxy) SET(handle, OPT_HAPROXYPROTOCOL, handle->haproxy);
  if (handle->http_version) SET(handle, OPT_HTTP_VERSION, handle->http_version);
  if (handle->follows) SET(handle, OPT_FOLLOWLOCATION, 1L);
}

/* ------------------------------------------------------------------------- */
/* A transfer                                                                */
/* ------------------------------------------------------------------------- */

static void apply(struct handle *handle, const struct rule *rule) {
  struct call *call = &handle->call;
  handle->delay = handle->waited ? 0 : rule->delay;
  call->mocked = copy_of(rule->id);
  call->action = rule->fail ? "fail" : rule->answers ? "response" : "delay";
}

/* libcurl goes on with another request: it follows a redirect, or tells who it is. */
static void go_on(struct handle *handle) {
  char *url = NULL, *where = NULL;
  if (handle->answered_by_us || handle->refused) url = copy_of(handle->call.url);
  else if (!real_easy_getinfo()(handle->easy, INFO_EFFECTIVE_URL, &where)) {
    /* CURLOPT_PORT is for the first one only. */
    long given = handle->port;
    handle->port = 0;
    url = shown_url(handle, where);
    handle->port = given;
  }
  char *mocked = handle->answered_by_us ? copy_of(handle->call.mocked) : NULL;
  finish(handle, NULL, false);
  if (!url || is_own(url)) {
    free(url);
    free(mocked);
    return;
  }
  begin_call(&handle->call, "GET", url, now());
  handle->call.mocked = mocked;
  handle->call.action = "response";
}

static void request_head(struct handle *handle, const char *data, size_t size) {
  struct call *call = &handle->call;
  handle->tunnel = size > 8 && !memcmp(data, "CONNECT ", 8);
  if (handle->tunnel) return;
  if (call->at == OVER || call->request_out) go_on(handle);
  if (call->at == OVER || call->request_head.size > MAX_HEAD) return;
  add(&call->request_head, data, size);
  const char *end = end_of_head(&call->request_head);
  if (!end) return;
  char *head = call->request_head.at;
  size_t verb = strcspn(head, " \r\n");
  if (verb && verb < sizeof call->method) {
    memcpy(call->method, head, verb);
    call->method[verb] = 0;
  }
  /* Of those behind a redirect a rule can only hold back the answer. */
  if (!call->mocked && !handle->refused) {
    struct rule *rule = rule_for(call->method, call->url);
    if (rule && !rule->fail && !rule->answers) apply(handle, rule);
  }
  call->request_out = true;
  call->request_chunks.on = is_chunked(head, end);
  start(handle, head, end);
  size_t rest = call->request_head.size - (size_t)(end - head);
  if (rest) body(call, REQUEST, &call->request_chunks, end, rest);
  drop(&call->request_head);
}

static void response_head(struct handle *handle, const char *data, size_t size) {
  struct call *call = &handle->call;
  if (handle->tunnel || call->at != WAITING || call->response_head.size > MAX_HEAD) return;
  /* Of `100 Continue` some versions don't tell the empty line at its end. */
  if (size > 5 && !memcmp(data, "HTTP/", 5)) call->response_head.size = 0;
  add(&call->response_head, data, size);
  const char *end = end_of_head(&call->response_head);
  if (!end) return;
  answered(handle, end);
  if (call->at == BODY) call->response_chunks.on = is_chunked(call->response_head.at, end);
  drop(&call->response_head);
}

/* How long the response is held back, in milliseconds from now. No longer than the app waits for it. */
static double pause_now(struct handle *handle) {
  if (handle->waited || handle->delay <= 0 || handle->tunnel) return 0;
  handle->waited = true;
  double left = handle->deadline ? handle->deadline - now() : 0;
  if (!handle->deadline || handle->delay < left) return handle->delay;
  handle->late = handle->guarded;
  return left > 0 ? left : 0.01;
}

/*
 * These are in place of what takes in the response, if a rule may hold it back
 * for longer than the app waits. Then it gets nothing, and libcurl stops, see
 * over(). They are set beforehand, as newer versions take no option meanwhile.
 */
static size_t guard_body(char *data, size_t size, size_t count, void *of) {
  struct handle *handle = of;
  if (handle->late) return 0;
  if (handle->write) return handle->write(data, size, count, handle->write_data);
  return fwrite(data, size, count, handle->write_data ? handle->write_data : stdout);
}

static size_t guard_header(char *data, size_t size, size_t count, void *of) {
  struct handle *handle = of;
  if (handle->late) return 0;
  if (handle->write_header) return handle->write_header(data, size, count, handle->header_data);
  if (!handle->header_data) return size * count;
  return handle->write ? handle->write(data, size, count, handle->header_data) : fwrite(data, size, count, handle->header_data);
}

static bool may_be_late(const struct handle *handle) {
  for (size_t i = 0; handle->deadline && i < rule_count; i++) {
    if (rules[i].enabled && !rules[i].fail && !rules[i].answers && rules[i].delay > 0) return true;
  }
  return false;
}

static int listener(void *easy, int kind, char *data, size_t size, void *of) {
  struct handle *handle = of;
  int error = errno, cancel;
  bool own = handle->easy == easy; /* with DNS over HTTPS libcurl has some of its own */
  if (own && kind != TEXT && !handle->late && enter(&cancel)) {
    double ms = kind == HEADER_IN ? pause_now(handle) : 0;
    if (ms > 0) {
      leave(cancel);
      wait_ms(ms);
      if (!enter(&cancel)) goto forward;
    }
    struct call *call = &handle->call;
    if (handle->late) ;
    else if (kind == HEADER_OUT) request_head(handle, data, size);
    else if (kind == HEADER_IN) response_head(handle, data, size);
    else if (handle->tunnel || call->at == OVER) ;
    else if (kind == DATA_OUT) body(call, REQUEST, &call->request_chunks, data, size);
    else if (kind == DATA_IN && call->at == BODY) body(call, RESPONSE, &call->response_chunks, data, size);
    leave(cancel);
  }
forward:
  errno = error;
  if (!handle->verbose || (own && handle->late && kind != TEXT)) return 0;
  if (handle->debug) return handle->debug(easy, kind, data, size, handle->debug_data);
  /* What libcurl prints if there is no such function. */
  static const char *const signs[] = {"* ", "< ", "> "};
  if (kind >= TEXT && kind <= HEADER_OUT) {
    FILE *file = handle->errors ? handle->errors : stderr;
    fwrite(signs[kind], 2, 1, file);
    fwrite(data, size, 1, file);
  }
  return 0;
}

/* A handle is about to be used. Returns NULL if its call is none of ours. */
static struct handle *begin(void *easy, void *caller) {
  int cancel;
  if (!port || !easy || !enter(&cancel)) return NULL;
  double began = now(), pause = 0;
  struct handle *handle = find_or_make(easy);
  if (handle && handle->active) handle = NULL; /* libcurl will say so */
  if (handle) {
    free(handle->shown);
    free(handle->redirect);
    handle->shown = handle->redirect = NULL;
    char *text = NULL, *url;
    if (handle->curlu && real_url_get()) real_url_get()(handle->curlu, 0, &text, 0);
    url = shown_url(handle, text ? text : handle->url);
    if (text && real_free()) real_free()(text);
    if (!url || is_own(url)) {
      free(url);
      handle = NULL;
    } else {
      refresh_rules();
      end_call(&handle->call);
      begin_call(&handle->call, handle->custom ? handle->custom : handle->verb, url, began);
      handle->active = true;
      handle->tunnel = handle->refused = handle->answered_by_us = handle->waited = handle->late = handle->guarded = false;
      handle->delay = 0;
      handle->caller = caller;
      struct rule *rule = rule_for(handle->call.method, url);
      bool goes_elsewhere = rule && (rule->fail || rule->answers);
      if (rule && (!goes_elsewhere || divert(handle, rule))) {
        apply(handle, rule);
        if (goes_elsewhere) {
          handle->shown = strdup(url);
          free(handle->origin);
          handle->origin = origin_of(url);
          if (rule->fail) {
            handle->refused = true;
            free(handle->fail);
            handle->fail = strdup(rule->fail);
            pause = rule->delay;
          } else handle->answered_by_us = true;
          /* The collector does the waiting. */
          handle->delay = 0;
        }
      } else if (goes_elsewhere) undo(handle);
      SET(handle, OPT_DEBUGDATA, handle);
      SET(handle, OPT_DEBUGFUNCTION, listener);
      SET(handle, OPT_VERBOSE, 1L);
      handle->deadline = handle->timeout > 0 ? now() + (double)handle->timeout : 0;
      if (may_be_late(handle)) {
        handle->guarded = true;
        SET(handle, OPT_WRITEDATA, handle);
        SET(handle, OPT_HEADERDATA, handle);
        SET(handle, OPT_WRITEFUNCTION, guard_body);
        SET(handle, OPT_HEADERFUNCTION, guard_header);
      }
    }
  }
  leave(cancel);
  if (pause > 0) wait_ms(pause);
  return handle;
}

/* The options that are ours go out. */
static void restore(struct handle *handle) {
  handle->active = false;
  SET(handle, OPT_VERBOSE, handle->verbose ? 1L : 0L);
  SET(handle, OPT_DEBUGFUNCTION, handle->debug);
  SET(handle, OPT_DEBUGDATA, handle->debug_data);
  if (handle->answered_by_us || handle->refused) undo(handle);
  if (handle->guarded) {
    SET(handle, OPT_WRITEFUNCTION, handle->write);
    SET(handle, OPT_HEADERFUNCTION, handle->write_header);
    SET(handle, OPT_WRITEDATA, handle->write_data ? handle->write_data : stdout);
    SET(handle, OPT_HEADERDATA, handle->header_data);
  }
}

/* libcurl is done with it. Returns what the app is told. */
static int over(struct handle *handle, int result) {
  int cancel;
  bool turn = enter(&cancel);
  if (handle->late && result == WRITE_ERROR) {
    result = TIMED_OUT;
    if (handle->error_buffer) snprintf(handle->error_buffer, 256, "Operation timed out after %ld milliseconds with 0 bytes received", handle->timeout);
  }
  if (turn && handle->refused && result == COULDNT_CONNECT && handle->error_buffer) {
    /* It has the address in there that we have sent it to. */
    snprintf(handle->error_buffer, 256, "Failed to connect to %.100s: %.120s", handle->origin ? strstr(handle->origin, "://") + 3 : "", handle->fail);
  }
  if (turn) {
    if (!result) finish(handle, NULL, false);
    else if ((result == WRITE_ERROR || result == ABORTED) && handle->call.at == BODY) finish(handle, NULL, true);
    else {
      struct text error = {0};
      const char *more = handle->error_buffer;
      if (handle->refused) say(&error, handle->fail);
      else {
        sayf(&error, "curl: (%d) ", result);
        say(&error, more && *more ? more : real_easy_strerror() ? real_easy_strerror()(result) : "");
      }
      finish(handle, error.at ? error.at : "failed", false);
      drop(&error);
    }
  }
  restore(handle);
  if (turn) leave(cancel);
  return result;
}

/* The app takes a handle back, whether it is done or not. */
static void give_up(struct handle *handle) {
  int cancel;
  bool turn = enter(&cancel);
  if (turn) {
    bool whole = handle->call.at == BODY && handle->call.response_chunks.over;
    if (handle->call.started) finish(handle, NULL, !whole && handle->call.at == BODY);
    else end_call(&handle->call);
  }
  restore(handle);
  if (turn) leave(cancel);
}

/* The one of a transfer under way. */
static struct handle *active(void *easy) {
  int cancel;
  if (!port || !enter(&cancel)) return NULL;
  struct handle *handle = find(easy);
  leave(cancel);
  return handle && handle->active ? handle : NULL;
}

/* ------------------------------------------------------------------------- */
/* What stands in front of libcurl                                           */
/* ------------------------------------------------------------------------- */

EXPORT int curl_easy_setopt(void *easy, int option, ...) {
  va_list values;
  va_start(values, option);
  void *value = va_arg(values, void *);
  va_end(values);
  int cancel, error = errno;
  if (!port || !easy || !is_noted(option) || is_curl(CALLER) || !enter(&cancel)) return real_easy_setopt()(easy, option, value);
  struct handle *handle = find_or_make(easy);
  /* These come back once the transfer is over. */
  bool later = handle && handle->active && (option == OPT_VERBOSE || option == OPT_DEBUGFUNCTION || option == OPT_DEBUGDATA ||
    (handle->guarded && (option == OPT_WRITEFUNCTION || option == OPT_HEADERFUNCTION || option == OPT_WRITEDATA || option == OPT_HEADERDATA)));
  int result = later ? 0 : real_easy_setopt()(easy, option, value);
  if (handle && !result) note(handle, option, value);
  leave(cancel);
  errno = error;
  return result;
}

EXPORT int curl_easy_perform(void *easy) {
  void *caller = CALLER;
  if (is_curl(caller)) return real_easy_perform()(easy);
  int error = errno;
  struct handle *handle = begin(easy, caller);
  errno = error;
  int result = real_easy_perform()(easy);
  error = errno;
  if (handle) result = over(handle, result);
  errno = error;
  return result;
}

EXPORT int curl_easy_getinfo(void *easy, int info, ...) {
  va_list values;
  va_start(values, info);
  char **value = va_arg(values, char **);
  va_end(values);
  int result = real_easy_getinfo()(easy, info, value), cancel;
  if (result || !value || !*value || !port || (info != INFO_EFFECTIVE_URL && info != INFO_REDIRECT_URL && info != INFO_RESPONSE_CODE) || is_curl(CALLER) || !enter(&cancel)) return result;
  struct handle *handle = find(easy);
  if (info == INFO_RESPONSE_CODE) {
    if (handle && handle->late) *(long *)value = 0;
  } else if (handle && handle->shown) {
    char start[64];
    int size = snprintf(start, sizeof start, "http://127.0.0.1:%d/", port);
    if (info == INFO_EFFECTIVE_URL) *value = handle->shown;
    else if (handle->origin && !strncmp(*value, start, (size_t)size)) {
      struct text url = {0};
      say(&url, handle->origin);
      say(&url, *value + size - 1);
      free(handle->redirect);
      handle->redirect = url.at;
      if (url.at) *value = url.at;
    }
  }
  leave(cancel);
  return result;
}

EXPORT void curl_easy_reset(void *easy) {
  int cancel;
  bool turn = port && !is_curl(CALLER) && enter(&cancel);
  struct handle *handle = turn ? find(easy) : NULL;
  if (handle && !handle->active) forget(handle), handle->late = false;
  if (turn) leave(cancel);
  real_easy_reset()(easy);
}

EXPORT void *curl_easy_duphandle(void *easy) {
  void *copy = real_easy_duphandle()(easy);
  int cancel;
  if (!copy || !port || is_curl(CALLER) || !enter(&cancel)) return copy;
  struct handle *from = find(easy), *to = from ? find_or_make(copy) : NULL;
  if (to) {
    forget(to);
    char **old[] = WORDS(from), **new[] = WORDS(to);
    for (size_t i = 0; i < sizeof old / sizeof *old; i++) *new[i] = copy_of(*old[i]);
    to->curlu = from->curlu, to->connect_to = from->connect_to, to->debug_data = from->debug_data;
    /* That one libcurl doesn't copy. */
    to->error_buffer = NULL;
    to->write = from->write, to->write_header = from->write_header;
    to->write_data = from->write_data, to->header_data = from->header_data;
    to->debug = from->debug, to->errors = from->errors, to->verb = from->verb;
    to->port = from->port, to->http_version = from->http_version, to->local_port = from->local_port;
    to->protocols = from->protocols, to->haproxy = from->haproxy, to->timeout = from->timeout;
    to->verbose = from->verbose, to->follows = from->follows, to->has_protocols = from->has_protocols;
    if (from->active) {
      to->answered_by_us = from->answered_by_us || from->refused;
      to->guarded = from->guarded;
      restore(to);
      to->answered_by_us = to->guarded = false;
    }
  }
  leave(cancel);
  return copy;
}

EXPORT void curl_easy_cleanup(void *easy) {
  if (!port || !easy || is_curl(CALLER)) {
    real_easy_cleanup()(easy);
    return;
  }
  struct handle *handle = active(easy);
  if (handle) give_up(handle);
  int cancel;
  if (enter(&cancel)) {
    if ((handle = find(easy))) forget_all(handle);
    leave(cancel);
  }
  real_easy_cleanup()(easy);
}

EXPORT int curl_multi_add_handle(void *multi, void *easy) {
  void *caller = CALLER;
  if (is_curl(caller)) return real_multi_add_handle()(multi, easy);
  struct handle *handle = begin(easy, caller);
  int result = real_multi_add_handle()(multi, easy);
  if (handle && result) {
    end_call(&handle->call);
    restore(handle);
  }
  return result;
}

EXPORT int curl_multi_remove_handle(void *multi, void *easy) {
  int result = real_multi_remove_handle()(multi, easy);
  if (is_curl(CALLER)) return result;
  struct handle *handle = result ? NULL : active(easy);
  if (handle) give_up(handle);
  return result;
}

EXPORT struct message *curl_multi_info_read(void *multi, int *left) {
  struct message *message = real_multi_info_read()(multi, left);
  if (!message || message->kind != 1 || is_curl(CALLER)) return message;
  struct handle *handle = active(message->easy);
  if (handle) message->data.result = over(handle, message->data.result);
  return message;
}

/* ------------------------------------------------------------------------- */
/* The process                                                               */
/* ------------------------------------------------------------------------- */

/* Take us out of LD_PRELOAD again: what this process starts may not be able to load us, and has no use for it. */
static void take_out(void) {
  char *value = getenv("LD_PRELOAD");
  Dl_info info;
  if (!value || !dladdr((void *)take_out, &info) || !info.dli_fname) return;
  size_t size = strlen(info.dli_fname);
  char *at = strstr(value, info.dli_fname);
  if (!at) return;
  if (at > value) memmove(at - 1, at + size, strlen(at + size) + 1);
  else if (at[size]) memmove(at, at + size + 1, strlen(at + size));
  else unsetenv("LD_PRELOAD");
}

__attribute__((constructor)) static void at_start(void) {
  int error = errno;
  take_out();
  const char *number = getenv("NETBRIDGE_PORT"), *secret = getenv("NETBRIDGE_TOKEN"), *limit = getenv("NETBRIDGE_BODY_LIMIT");
  int given = number ? atoi(number) : 0;
  is_curl_program = !strcmp(program_invocation_short_name, "curl");
  if (given > 0 && given < 65536 && secret && strlen(secret) < 200 && (token = strdup(secret))) {
    if (limit && *limit) body_limit = strtoull(limit, NULL, 10);
    owner = getpid();
    port = given;
  }
  errno = error;
}

/* Write what is left, and close without cutting anything off. */
__attribute__((destructor)) static void at_end(void) {
  int cancel;
  if (!port || owner != getpid() || link_fd < 0 || !enter(&cancel)) return;
  /* Without its answer by now, nobody is waited for a second time. */
  if (known) wait_until = now() + PATIENCE;
  if (connected() && meet(patience())) {
    say(&unsent, "0\r\n\r\n");
    flush(patience());
    while (connected() && sent_already >= unsent.size && take_in() >= 0 && wait_for(link_fd, POLLIN, patience())) continue;
  }
  port = 0;
  disconnect();
  leave(cancel);
}
