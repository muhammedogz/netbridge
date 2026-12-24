/*
 * An app that uses libcurl in many ways, and prints what it gets to see. The
 * functions of libcurl are declared in here, so that its headers need not be
 * installed.
 */
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

typedef void CURL;
typedef struct {
  int msg;
  CURL *easy;
  union {
    void *whatever;
    int result;
  } data;
} CURLMsg;
int curl_global_init(long);
CURL *curl_easy_init(void);
int curl_easy_setopt(CURL *, int, ...);
int curl_easy_perform(CURL *);
int curl_easy_getinfo(CURL *, int, ...);
void curl_easy_cleanup(CURL *);
void curl_easy_reset(CURL *);
CURL *curl_easy_duphandle(CURL *);
void *curl_multi_init(void);
int curl_multi_add_handle(void *, CURL *);
int curl_multi_remove_handle(void *, CURL *);
int curl_multi_perform(void *, int *);
int curl_multi_wait(void *, void *, unsigned, int, int *);
CURLMsg *curl_multi_info_read(void *, int *);
int curl_multi_cleanup(void *);
void *curl_slist_append(void *, const char *);
void *curl_url(void);
int curl_url_set(void *, int, const char *, unsigned);
void curl_url_cleanup(void *);

enum {
  WRITEDATA = 10001, URL = 10002, ERRORBUFFER = 10010, POSTFIELDS = 10015, HTTPHEADER = 10023, CUSTOMREQUEST = 10036, STDERR_ = 10037,
  DEBUGDATA = 10095, CURLU_ = 10282, READDATA = 10009, WRITEFUNCTION = 20011, READFUNCTION = 20012, DEBUGFUNCTION = 20094,
  VERBOSE = 41, NOBODY = 44, UPLOAD = 46, POST = 47, FOLLOWLOCATION = 52, HTTPGET = 80, NOSIGNAL = 99, TIMEOUT_MS = 155,
};
enum { EFFECTIVE_URL = 0x100001, RESPONSE_CODE = 0x200002, PRIVATE = 0x100015 };

static const char *origin;

struct body {
  char text[4096];
  size_t size;
  size_t limit;
};

static size_t take(char *data, size_t size, size_t count, void *of) {
  struct body *body = of;
  size *= count;
  if (body->limit && body->size + size > body->limit) return 0;
  size_t part = sizeof body->text - 1 - body->size < size ? sizeof body->text - 1 - body->size : size;
  memcpy(body->text + body->size, data, part);
  body->size += part;
  return size;
}

static size_t give(char *data, size_t size, size_t count, void *of) {
  const char **left = of;
  size_t part = strlen(*left) < size * count ? strlen(*left) : size * count;
  if (part > 5) part = 5;
  memcpy(data, *left, part);
  *left += part;
  return part;
}

static const char *name;

static CURL *ask(struct body *body, const char *path) {
  char url[512];
  snprintf(url, sizeof url, "%s%s%ccase=%s", origin, path, strchr(path, '?') ? '&' : '?', name);
  CURL *easy = curl_easy_init();
  memset(body, 0, sizeof *body);
  curl_easy_setopt(easy, URL, url);
  curl_easy_setopt(easy, WRITEFUNCTION, take);
  curl_easy_setopt(easy, WRITEDATA, body);
  curl_easy_setopt(easy, NOSIGNAL, 1L);
  return easy;
}

static void show(CURL *easy, int result, struct body *body) {
  long status = 0;
  char *url = NULL;
  curl_easy_getinfo(easy, RESPONSE_CODE, &status);
  curl_easy_getinfo(easy, EFFECTIVE_URL, &url);
  char *path = url ? strstr(url, "://") : NULL;
  path = path ? strchr(path + 3, '/') : NULL;
  printf("%s %d %ld %s %.40s\n", name, result, status, path ? path : "-", body->text);
}

static void run(CURL *easy, struct body *body) { show(easy, curl_easy_perform(easy), body); }

static void get(void) {
  struct body body;
  CURL *easy = ask(&body, "/json");
  run(easy, &body);
  curl_easy_cleanup(easy);
}

static void again(void) {
  struct body body;
  char error[256] = "";
  CURL *easy = ask(&body, "/echo");
  curl_easy_setopt(easy, ERRORBUFFER, error);
  curl_easy_setopt(easy, POSTFIELDS, "one");
  run(easy, &body);
  memset(&body, 0, sizeof body);
  curl_easy_setopt(easy, POSTFIELDS, "two");
  curl_easy_setopt(easy, CUSTOMREQUEST, "PATCH");
  run(easy, &body);
  curl_easy_setopt(easy, CUSTOMREQUEST, NULL);
  curl_easy_setopt(easy, URL, "http://127.0.0.1:9/?case=again");
  run(easy, &body);
  puts(error[0] ? "told why" : "not told why");
  curl_easy_reset(easy);
  puts(curl_easy_perform(easy) ? "no url" : "?");
  curl_easy_cleanup(easy);
}

static void head_and_redirect(void) {
  struct body body;
  CURL *easy = ask(&body, "/json");
  curl_easy_setopt(easy, NOBODY, 1L);
  run(easy, &body);
  curl_easy_cleanup(easy);
  easy = ask(&body, "/moved");
  curl_easy_setopt(easy, FOLLOWLOCATION, 1L);
  run(easy, &body);
  curl_easy_cleanup(easy);
}

static void upload(void) {
  struct body body;
  const char *left = "from a function";
  CURL *easy = ask(&body, "/echo");
  curl_easy_setopt(easy, UPLOAD, 1L);
  curl_easy_setopt(easy, READFUNCTION, give);
  curl_easy_setopt(easy, READDATA, &left);
  run(easy, &body);
  curl_easy_cleanup(easy);
}

static int count(CURL *easy, int kind, char *data, size_t size, void *of) {
  (void)easy, (void)data;
  if (size && kind < 5) ((int *)of)[kind]++;
  return 0;
}

static void own_debug(void) {
  struct body body;
  int counts[5] = {0};
  CURL *easy = ask(&body, "/json");
  curl_easy_setopt(easy, DEBUGFUNCTION, count);
  curl_easy_setopt(easy, DEBUGDATA, counts);
  run(easy, &body);
  printf("quiet: %d %d\n", counts[1], counts[2]);
  curl_easy_setopt(easy, VERBOSE, 1L);
  run(easy, &body);
  printf("heard: %d %d %d\n", counts[1] > 3, counts[2], counts[3]);
  /* What libcurl prints by itself, without what is different each time. */
  char *text = NULL;
  size_t size = 0;
  FILE *file = open_memstream(&text, &size);
  curl_easy_setopt(easy, DEBUGFUNCTION, NULL);
  curl_easy_setopt(easy, STDERR_, file);
  run(easy, &body);
  fclose(file);
  for (char *line = strtok(text, "\r\n"); line; line = strtok(NULL, "\r\n")) if (*line != '*' && !strstr(line, "Date") && !strstr(line, "Host")) puts(line);
  free(text);
  curl_easy_cleanup(easy);
}

static void stopped(void) {
  struct body body;
  CURL *easy = ask(&body, "/big?kb=300");
  body.limit = 10;
  printf("%s %d\n", name, curl_easy_perform(easy));
  curl_easy_cleanup(easy);
  easy = ask(&body, "/slow?times=100");
  curl_easy_setopt(easy, TIMEOUT_MS, 300L);
  printf("%s %d\n", name, curl_easy_perform(easy));
  curl_easy_cleanup(easy);
  easy = ask(&body, "/boom");
  run(easy, &body);
  curl_easy_cleanup(easy);
}

static void several(void) {
  struct body bodies[4];
  CURL *easy[4];
  static const char *const paths[] = {"/json", "/gzip", "/boom", "/slow?times=100"};
  void *multi = curl_multi_init();
  for (int i = 0; i < 4; i++) {
    easy[i] = ask(&bodies[i], paths[i]);
    curl_multi_add_handle(multi, easy[i]);
  }
  int results[4] = {-1, -1, -1, -1}, running, left;
  for (int over = 0; over < 3;) {
    curl_multi_perform(multi, &running);
    for (CURLMsg *message; (message = curl_multi_info_read(multi, &left));) {
      for (int i = 0; i < 4; i++) if (message->easy == easy[i]) results[i] = message->data.result;
      over++;
    }
    curl_multi_wait(multi, NULL, 0, 20, NULL);
  }
  for (int i = 0; i < 4; i++) {
    curl_multi_remove_handle(multi, easy[i]);
    if (i != 1 && i != 3) show(easy[i], results[i], &bodies[i]);
    curl_easy_cleanup(easy[i]);
  }
  printf("%s %d %d\n", name, results[1], results[3]);
  curl_multi_cleanup(multi);
}

static void copied(void) {
  struct body body, other;
  CURL *easy = ask(&body, "/echo");
  curl_easy_setopt(easy, POSTFIELDS, "copied");
  CURL *copy = curl_easy_duphandle(easy);
  curl_easy_cleanup(easy);
  memset(&other, 0, sizeof other);
  curl_easy_setopt(copy, WRITEDATA, &other);
  run(copy, &other);
  curl_easy_cleanup(copy);
}

static void with_parts(void) {
  struct body body;
  char url[256];
  CURL *easy = ask(&body, "/nowhere");
  void *parts = curl_url();
  snprintf(url, sizeof url, "%s/json?case=%s", origin, name);
  curl_url_set(parts, 0, url, 0);
  curl_easy_setopt(easy, CURLU_, parts);
  run(easy, &body);
  curl_easy_cleanup(easy);
  curl_url_cleanup(parts);
}

static size_t ask_in_between(char *data, size_t size, size_t count, void *of) {
  if (!*(int *)of) {
    struct body body;
    CURL *easy = ask(&body, "/json");
    *(int *)of = 1 + curl_easy_perform(easy);
    curl_easy_cleanup(easy);
  }
  (void)data;
  return size * count;
}

static void inside_another(void) {
  struct body body;
  int done = 0;
  CURL *easy = ask(&body, "/terse");
  curl_easy_setopt(easy, WRITEFUNCTION, ask_in_between);
  curl_easy_setopt(easy, WRITEDATA, &done);
  printf("%s %d", name, curl_easy_perform(easy));
  printf(" %d\n", done);
  curl_easy_cleanup(easy);
}

static void *many(void *of) {
  struct body body;
  for (int i = 0; i < 25; i++) {
    CURL *easy = ask(&body, "/json");
    if (!curl_easy_perform(easy) && body.size > 10) ++*(int *)of;
    curl_easy_cleanup(easy);
  }
  return NULL;
}

static void in_threads(void) {
  pthread_t threads[8];
  int good[8] = {0}, all = 0;
  for (int i = 0; i < 8; i++) pthread_create(&threads[i], NULL, many, &good[i]);
  for (int i = 0; i < 8; i++) pthread_join(threads[i], NULL), all += good[i];
  printf("%s %d\n", name, all);
}

static void in_a_child(void) {
  fflush(stdout);
  pid_t child = fork();
  if (!child) {
    get();
    fflush(stdout);
    exit(3);
  }
  int status;
  waitpid(child, &status, 0);
  printf("%s %d\n", name, WEXITSTATUS(status));
  fflush(stdout);
  status = system("echo \"[$LD_PRELOAD]\"");
  get();
}

#define CASE(function) {#function, function}
static const struct {
  const char *name;
  void (*run)(void);
} cases[] = {
  CASE(get), CASE(again), CASE(head_and_redirect), CASE(upload), CASE(own_debug), CASE(stopped), CASE(several), CASE(copied),
  CASE(with_parts), CASE(inside_another), CASE(in_threads), CASE(in_a_child),
};

/* Ways to end, each after a call. */
static void at_the_end(void) {
  name = "at_the_end";
  get();
}

int main(int count, char **given) {
  origin = getenv("ORIGIN");
  curl_global_init(3);
  if (count > 1) {
    name = given[1];
    if (!strcmp(name, "with_a_call_at_the_end")) atexit(at_the_end);
    get();
    fflush(stdout);
    if (!strcmp(name, "by_exit")) exit(7);
    if (!strcmp(name, "at_once")) _exit(8);
    if (!strcmp(name, "by_a_signal")) raise(SIGTERM);
    if (!strcmp(name, "by_a_crash")) abort();
    if (!strcmp(name, "by_hanging")) raise(SIGKILL);
    return 0;
  }
  for (size_t i = 0; i < sizeof cases / sizeof *cases; i++) {
    name = cases[i].name;
    cases[i].run();
  }
  return 5;
}
