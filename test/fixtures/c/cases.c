/*
 * An app that uses libcurl in many ways, and prints what it gets to see. The
 * functions of libcurl are declared in here, so that its headers need not be
 * installed.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <link.h>
#include <poll.h>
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
int curl_multi_setopt(void *, int, ...);
void *curl_share_init(void);
int curl_share_setopt(void *, int, ...);
int curl_share_cleanup(void *);
int curl_easy_pause(CURL *, int);
int curl_multi_socket_action(void *, int, int, int *);
void *curl_slist_append(void *, const char *);
void *curl_url(void);
int curl_url_set(void *, int, const char *, unsigned);
void curl_url_cleanup(void *);

enum {
  WRITEDATA = 10001, URL = 10002, ERRORBUFFER = 10010, POSTFIELDS = 10015, HTTPHEADER = 10023, CUSTOMREQUEST = 10036, STDERR_ = 10037,
  DEBUGDATA = 10095, CURLU_ = 10282, READDATA = 10009, WRITEFUNCTION = 20011, READFUNCTION = 20012, DEBUGFUNCTION = 20094,
  VERBOSE = 41, NOBODY = 44, UPLOAD = 46, POST = 47, FOLLOWLOCATION = 52, HTTPGET = 80, NOSIGNAL = 99, CONNECT_ONLY = 141, TIMEOUT_MS = 155,
  HTTP_VERSION = 84, NOPROGRESS = 43, PORT = 3, SHARE = 10100, SOCKETFUNCTION = 20001, SOCKETDATA = 10002, TIMERFUNCTION = 20004, TIMERDATA = 10005, HTTPAUTH = 107, USERPWD = 10005, XFERINFOFUNCTION = 20219, PUSHFUNCTION = 20014, PUSHDATA = 10015,
};
enum { EFFECTIVE_URL = 0x100001, REDIRECT_URL = 0x10001f, RESPONSE_CODE = 0x200002, PRIVATE = 0x100015 };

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

static int get_quietly(void) {
  struct body body;
  CURL *easy = ask(&body, "/json");
  int good = !curl_easy_perform(easy) && body.size > 10;
  curl_easy_cleanup(easy);
  return good;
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

/* What libcurl gives to a function if the app never says what. */
static size_t to_file(char *data, size_t size, size_t count, void *of) {
  printf("%s: ", of == stdout ? "stdout" : of ? "?" : "nothing");
  return of ? fwrite(data, size, count, of) : size * count;
}

static void unset_data(void) {
  struct body body;
  CURL *easy = ask(&body, "/json");
  curl_easy_reset(easy);
  char url[256];
  snprintf(url, sizeof url, "%s/json?case=%s", origin, name);
  curl_easy_setopt(easy, URL, url);
  curl_easy_setopt(easy, WRITEFUNCTION, to_file);
  curl_easy_setopt(easy, TIMEOUT_MS, 20000L);
  for (int i = 0; i < 2; i++) printf(" %d\n", curl_easy_perform(easy));
  curl_easy_setopt(easy, WRITEDATA, NULL);
  for (int i = 0; i < 2; i++) printf(" %d\n", curl_easy_perform(easy));
  curl_easy_setopt(easy, TIMEOUT_MS, 0L);
  printf(" %d\n", curl_easy_perform(easy));
  curl_easy_cleanup(easy);
}

static void drive(void *multi) {
  int running = 1;
  while (running) {
    curl_multi_perform(multi, &running);
    if (running) curl_multi_wait(multi, NULL, 0, 50, NULL);
  }
}

/* The multi goes away with a handle in it, which is used again. */
static void left_in_multi(void) {
  struct body body;
  int counts[5] = {0};
  void *multi = curl_multi_init();
  CURL *easy = ask(&body, "/answer");
  curl_easy_setopt(easy, FOLLOWLOCATION, 1L);
  curl_multi_add_handle(multi, easy);
  drive(multi);
  curl_multi_cleanup(multi);
  char url[256];
  snprintf(url, sizeof url, "%s/moved?case=%s", origin, name);
  memset(&body, 0, sizeof body);
  curl_easy_setopt(easy, URL, url);
  run(easy, &body);
  curl_easy_setopt(easy, DEBUGFUNCTION, count);
  curl_easy_setopt(easy, DEBUGDATA, counts);
  curl_easy_setopt(easy, VERBOSE, 1L);
  memset(&body, 0, sizeof body);
  run(easy, &body);
  printf("heard: %d %d\n", counts[1] > 3, counts[2]);
  curl_easy_cleanup(easy);
}

/* It never asks what has become of them. */
static void not_asked(void) {
  struct body body, other;
  void *multi = curl_multi_init();
  CURL *easy = ask(&body, "/json"), *second = ask(&other, "/json");
  curl_easy_setopt(second, NOBODY, 1L);
  curl_multi_add_handle(multi, easy);
  curl_multi_add_handle(multi, second);
  drive(multi);
  curl_multi_remove_handle(multi, easy);
  curl_multi_remove_handle(multi, second);
  curl_easy_cleanup(easy);
  curl_easy_cleanup(second);
  curl_multi_cleanup(multi);
  puts(body.text);
}

static void reset_in_multi(void) {
  struct body body;
  char url[256];
  void *multi = curl_multi_init();
  CURL *easy = ask(&body, "/answer");
  curl_easy_setopt(easy, TIMEOUT_MS, 20000L);
  curl_multi_add_handle(multi, easy);
  drive(multi);
  curl_easy_reset(easy);
  curl_multi_remove_handle(multi, easy);
  printf("%s %d\n", name, curl_easy_perform(easy));
  snprintf(url, sizeof url, "%s/json?case=%s", origin, name);
  curl_easy_setopt(easy, URL, url);
  memset(&body, 0, sizeof body);
  printf(" %d %s\n", curl_easy_perform(easy), body.text);
  curl_easy_cleanup(easy);
  curl_multi_cleanup(multi);
}

static void only_connected(void) {
  struct body body;
  CURL *easy = ask(&body, "/json");
  curl_easy_setopt(easy, CONNECT_ONLY, 1L);
  printf("%s %d\n", name, curl_easy_perform(easy));
  curl_easy_cleanup(easy);
}

static void asked_twice(void) {
  struct body body;
  char *first = NULL, *second = NULL, *url = NULL, other[512];
  CURL *easy = ask(&body, "/elsewhere");
  curl_easy_perform(easy);
  curl_easy_getinfo(easy, REDIRECT_URL, &first);
  curl_easy_getinfo(easy, REDIRECT_URL, &second);
  curl_easy_getinfo(easy, EFFECTIVE_URL, &url);
  snprintf(other, sizeof other, "%s/json?case=%s", origin, name);
  curl_easy_setopt(easy, URL, other);
  printf("%s %d %s %s\n", name, first == second, first ? strstr(first, "/next") : "-", url ? strstr(url, "/elsewhere") : "-");
  curl_easy_cleanup(easy);
}

/* With optimization the call is a jump, and seems to come from where the function was called: libcurl. */
static CURL *another;
__attribute__((optimize("O2"))) static int sets_another(void *of, long a, long b, long c, long d) { return curl_easy_setopt(another, WRITEFUNCTION, take); }

static void from_a_jump(void) {
  struct body body, other;
  CURL *easy = ask(&body, "/json");
  another = ask(&other, "/json");
  curl_easy_setopt(another, WRITEFUNCTION, NULL);
  curl_easy_setopt(another, TIMEOUT_MS, 20000L);
  curl_easy_setopt(easy, NOPROGRESS, 0L);
  curl_easy_setopt(easy, XFERINFOFUNCTION, sets_another);
  run(easy, &body);
  run(another, &other);
  curl_easy_cleanup(easy);
  curl_easy_cleanup(another);
}

/* 3 is another way to follow than 1, since 8.13: CUSTOMREQUEST is for the first request only. */
static void follows_by_code(void) {
  struct body body;
  char url[256];
  CURL *easy = ask(&body, "/answer");
  curl_easy_setopt(easy, FOLLOWLOCATION, 3L);
  curl_easy_setopt(easy, POSTFIELDS, "x");
  curl_easy_setopt(easy, CUSTOMREQUEST, "PATCH");
  curl_easy_perform(easy);
  snprintf(url, sizeof url, "%s/method/moved?case=%s", origin, name);
  curl_easy_setopt(easy, URL, url);
  memset(&body, 0, sizeof body);
  run(easy, &body);
  curl_easy_cleanup(easy);
}

/* The port is not in the URL. It counts for the second request too, the one with the password. */
static void port_apart(void) {
  struct body body;
  char url[256];
  CURL *easy = ask(&body, "/private");
  snprintf(url, sizeof url, "http://127.0.0.1/private?case=%s", name);
  curl_easy_setopt(easy, URL, url);
  curl_easy_setopt(easy, PORT, atol(strrchr(origin, ':') + 1));
  curl_easy_setopt(easy, HTTPAUTH, -17L);
  curl_easy_setopt(easy, USERPWD, "me:secret");
  run(easy, &body);
  curl_easy_cleanup(easy);
}

static int stop;
static void *goes_on(void *of) {
  while (!__atomic_load_n(&stop, __ATOMIC_RELAXED)) get_quietly();
  return NULL;
}

static void forks_meanwhile(void) {
  pthread_t threads[4];
  int good = 0;
  stop = 0;
  for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, goes_on, NULL);
  for (int i = 0; i < 40; i++) {
    pid_t child = fork();
    if (!child) _exit(get_quietly() ? 0 : 1);
    int status = -1;
    waitpid(child, &status, 0);
    good += status == 0;
  }
  __atomic_store_n(&stop, 1, __ATOMIC_RELAXED);
  for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
  printf("%s %d\n", name, good);
}

/* A fork gets the list of libraries locked for good if another thread is reading it just then. Nobody does that here. */
static int count_one(struct dl_phdr_info *info, size_t size, void *of) {
  ++*(int *)of;
  return 0;
}

static void forks_that_list(void) {
  pthread_t threads[4];
  int good = 0;
  stop = 0;
  for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, goes_on, NULL);
  for (int i = 0; i < 40; i++) {
    pid_t child = fork();
    int count = 0, status = -1;
    if (!child) _exit(dl_iterate_phdr(count_one, &count) || !count);
    waitpid(child, &status, 0);
    good += status == 0;
  }
  __atomic_store_n(&stop, 1, __ATOMIC_RELAXED);
  for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
  printf("%s %d\n", name, good);
}

/* Here a thread does, so a child must not. */
static int look_slowly(struct dl_phdr_info *info, size_t size, void *of) {
  usleep(1000);
  return 0;
}

static void *keeps_listing(void *of) {
  while (!__atomic_load_n(&stop, __ATOMIC_RELAXED)) dl_iterate_phdr(look_slowly, NULL);
  return NULL;
}

static void forks_while_listing(void) {
  pthread_t thread;
  int good = 0;
  stop = 0;
  pthread_create(&thread, NULL, keeps_listing, NULL);
  for (int i = 0; i < 20; i++) {
    usleep(1000);
    pid_t child = fork();
    if (!child) {
      get();
      fflush(stdout);
      _exit(0);
    }
    int status = -1;
    waitpid(child, &status, 0);
    good += status == 0;
  }
  __atomic_store_n(&stop, 1, __ATOMIC_RELAXED);
  pthread_join(thread, NULL);
  printf("%s %d\n", name, good);
}

/* A library that waits for a call of another thread while it is loaded. */
volatile int begins, is_over;
static void *asks_meanwhile(void *of) {
  while (!begins) usleep(1000);
  get_quietly();
  is_over = 1;
  return NULL;
}

static void loads_a_library(void) {
  pthread_t thread;
  pthread_create(&thread, NULL, asks_meanwhile, NULL);
  if (!dlopen(getenv("PLUGIN"), RTLD_NOW)) puts(dlerror());
  pthread_join(thread, NULL);
}

/* Two handles with the same connections. */
static void shared(void) {
  struct body body, other;
  void *share = curl_share_init();
  for (long what = 2; what <= 5; what++) curl_share_setopt(share, 1, what);
  CURL *one = ask(&body, "/json"), *two = ask(&other, "/json");
  curl_easy_setopt(one, SHARE, share);
  curl_easy_setopt(two, SHARE, share);
  run(one, &body);
  run(two, &other);
  curl_easy_cleanup(one);
  run(two, &other);
  curl_easy_cleanup(two);
  printf("%s %d\n", name, curl_share_cleanup(share));
}

/* It takes nothing in at first, and goes on later. */
static int pauses;
static size_t take_later(char *data, size_t size, size_t count, void *of) {
  if (!pauses++) return 0x10000001;
  return take(data, size, count, of);
}

static void paused(void) {
  struct body body;
  void *multi = curl_multi_init();
  CURL *easy = ask(&body, "/json");
  int running = 1, left;
  curl_easy_setopt(easy, WRITEFUNCTION, take_later);
  curl_easy_setopt(easy, TIMEOUT_MS, 20000L);
  curl_multi_add_handle(multi, easy);
  while (running) {
    curl_multi_perform(multi, &running);
    if (pauses == 1) printf("goes on: %d\n", curl_easy_pause(easy, 0));
    if (running) curl_multi_wait(multi, NULL, 0, 20, NULL);
  }
  CURLMsg *message = curl_multi_info_read(multi, &left);
  show(easy, message ? message->data.result : -1, &body);
  curl_multi_remove_handle(multi, easy);
  curl_easy_cleanup(easy);
  curl_multi_cleanup(multi);
}

/* As programs with an event loop do it. */
struct loop {
  struct pollfd files[8];
  long timer;
};

static int on_socket(CURL *easy, int file, int what, void *of, void *own) {
  struct loop *loop = of;
  int free = -1;
  for (int i = 0; i < 8; i++) {
    if (loop->files[i].fd == file) loop->files[i].fd = -1;
    if (loop->files[i].fd == -1) free = i;
  }
  if (what != 4) loop->files[free] = (struct pollfd){file, (what & 1 ? POLLIN : 0) | (what & 2 ? POLLOUT : 0)};
  return 0;
}

static int on_timer(void *multi, long ms, void *of) {
  ((struct loop *)of)->timer = ms;
  return 0;
}

static void by_events(void) {
  struct body bodies[3];
  CURL *easy[3];
  struct loop loop = {.timer = -1};
  void *multi = curl_multi_init();
  int running = 3, left;
  for (int i = 0; i < 8; i++) loop.files[i].fd = -1;
  curl_multi_setopt(multi, SOCKETFUNCTION, on_socket);
  curl_multi_setopt(multi, SOCKETDATA, &loop);
  curl_multi_setopt(multi, TIMERFUNCTION, on_timer);
  curl_multi_setopt(multi, TIMERDATA, &loop);
  for (int i = 0; i < 3; i++) curl_multi_add_handle(multi, easy[i] = ask(&bodies[i], i ? "/json" : "/answer"));
  while (running) {
    int count = poll(loop.files, 8, loop.timer < 0 || loop.timer > 100 ? 100 : loop.timer);
    if (!count) curl_multi_socket_action(multi, -1, 0, &running);
    for (int i = 0; count > 0 && i < 8; i++) {
      if (loop.files[i].fd >= 0 && loop.files[i].revents) curl_multi_socket_action(multi, loop.files[i].fd, (loop.files[i].revents & ~POLLOUT ? 1 : 0) | (loop.files[i].revents & POLLOUT ? 2 : 0), &running);
    }
  }
  int good = 0;
  for (CURLMsg *message; (message = curl_multi_info_read(multi, &left));) good += !message->data.result;
  for (int i = 0; i < 3; i++) {
    if (i) show(easy[i], 0, &bodies[i]);
    curl_multi_remove_handle(multi, easy[i]);
    curl_easy_cleanup(easy[i]);
  }
  printf("%s %d\n", name, good);
  curl_multi_cleanup(multi);
}

static int takes_push(CURL *parent, CURL *easy, size_t count, void *headers, void *of) {
  *(CURL **)of = easy;
  return !strcmp(name, "refuses_a_push");
}

/* The server sends one more than was asked for. The first handle is gone before that is over. */
static void takes_a_push(void) {
  static struct body body;
  char url[256];
  int running = 1, left;
  CURL *more = NULL;
  void *multi = curl_multi_init();
  curl_multi_setopt(multi, PUSHDATA, &more);
  curl_multi_setopt(multi, PUSHFUNCTION, takes_push);
  CURL *easy = ask(&body, "/json");
  snprintf(url, sizeof url, "%s/push", getenv("ORIGIN2"));
  curl_easy_setopt(easy, URL, url);
  curl_easy_setopt(easy, HTTP_VERSION, 5L);
  curl_easy_setopt(easy, TIMEOUT_MS, 20000L);
  curl_multi_add_handle(multi, easy);
  while (running) {
    curl_multi_perform(multi, &running);
    for (CURLMsg *message; (message = curl_multi_info_read(multi, &left));) {
      CURL *one = message->easy;
      printf("%s %s %d\n", name, one == easy ? "asked" : "pushed", message->data.result);
      curl_multi_remove_handle(multi, one);
      curl_easy_cleanup(one);
    }
    if (running) curl_multi_wait(multi, NULL, 0, 50, NULL);
  }
  curl_multi_cleanup(multi);
  printf("%s %d %s\n", name, more != NULL, body.text);
}

/* Each on its own, by name. */
static const struct {
  const char *name;
  void (*run)(void);
} others[] = {
  CASE(unset_data), CASE(left_in_multi), CASE(not_asked), CASE(reset_in_multi), CASE(only_connected), CASE(asked_twice), CASE(from_a_jump),
  CASE(follows_by_code), CASE(port_apart), CASE(shared), CASE(paused), CASE(by_events), CASE(forks_meanwhile), CASE(forks_that_list), CASE(forks_while_listing), CASE(loads_a_library), CASE(takes_a_push), {"refuses_a_push", takes_a_push},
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
    for (size_t i = 0; i < sizeof others / sizeof *others; i++) {
      if (strcmp(name, others[i].name)) continue;
      others[i].run();
      return 0;
    }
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
