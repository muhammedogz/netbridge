package netbridge;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * Calls that the app makes with grpc-java, and those that a server of it gets. They are seen between the app and the
 * library, where a message is still an object that knows its type. How it gets to the other side doesn't matter: Netty,
 * OkHttp, or within the process.
 */
final class Grpc {
    private static final int UNKNOWN = 2;

    /** One call, from either side. */
    private static final class Rpc {
        /** Null until the app starts it. */
        Call call;
        /** What the app's server was handling as it made the call. What comes back is for that. */
        Call inbound;
        /** Null if it didn't come from newCall(). */
        Object channel, method, options;
        /** The library knows where the server is, and will tell how it ended. */
        boolean isReal;
    }

    private static final Attached<Rpc> RPCS = new Attached<Rpc>();
    /** The one whose messages the thread is reading. */
    private static final ThreadLocal<Rpc> READING = new ThreadLocal<Rpc>();

    private Grpc() {
    }

    static void addTo(Weaver weaver) {
        String client = "io/grpc/internal/ClientCallImpl", listener = client + "$ClientStreamListenerImpl";
        weaver.add("io/grpc/internal/ManagedChannelImpl$RealChannel", "newCall", "", NEW_CALL)
            .add("io/grpc/internal/DelayedClientCall", "setCall", "", FOUND)
            .add("io/grpc/internal/DelayedClientCall", "start", "", START)
            .add("io/grpc/internal/DelayedClientCall", "cancel", "(Lio/grpc/Status;", GIVEN_UP)
            .add(client, "start", "", START)
            .add(client, "sendMessage", "", SENT)
            .add(client, "cancel", "", CANCEL)
            .add(client, "closeObserver", "", CLOSED)
            .add(listener, "headersRead", "", ANSWERED)
            .add("io/grpc/MethodDescriptor", "parseResponse", "", RECEIVED);
        for (String what : new String[] {"HeadersRead", "MessagesAvailable", "StreamClosed", "StreamOnReady"}) weaver.add(listener + "$1" + what, "runInContext", "", CALLBACK);

        String server = "io/grpc/internal/ServerCallImpl";
        weaver.add("io/grpc/internal/ServerImpl$ServerTransportListenerImpl", "startWrappedCall", "", REQUEST)
            .add(server, "sendHeaders", "", ANSWER)
            .add(server, "close", "", CLOSE)
            .add("io/grpc/internal/ServerImpl", "start", "()", new Hook() {
                @Override
                Object after(Object state, Object self, Object[] args, Object result) throws Exception {
                    Servers.listens((Integer) Its.call(self, "getPort"));
                    return result;
                }
            });
        for (String what : new String[] {"messagesAvailable", "halfClosed", "closed", "onReady"}) weaver.add(server + "$ServerStreamListenerImpl", what, "", WORK);
    }

    // Both sides

    /** Metadata, as pairs of names and values. */
    private static Headers headersIn(Object metadata) throws Exception {
        Headers headers = new Headers();
        byte[][] all = (byte[][]) Its.call(metadata, "serialize");
        for (int i = 0; all != null && i + 1 < all.length; i += 2) {
            if (all[i] == null || all[i + 1] == null) continue;
            String name = new String(all[i], StandardCharsets.US_ASCII);
            headers.add(name, name.endsWith("-bin") ? Base64.getEncoder().encodeToString(all[i + 1]) : new String(all[i + 1], StandardCharsets.US_ASCII));
        }
        return headers;
    }

    private static Call begin(Rpc rpc, String source, boolean isSecure, Object authority, Headers headers, Call parent, List<Message> stack) throws Exception {
        String kind = String.valueOf(Its.call(rpc.method, "getType"));
        if (headers.get("content-type") == null) headers.add("content-type", "application/grpc");
        return new Call("POST", (isSecure ? "https://" : "http://") + authority + "/" + Its.call(rpc.method, "getFullMethodName"), headers, parent, new Message().add("source", source).add("http2", true)
            .add("stack", stack).add("requestStream", kind.equals("CLIENT_STREAMING") || kind.equals("BIDI_STREAMING")).add("responseStream", kind.equals("SERVER_STREAMING") || kind.equals("BIDI_STREAMING")));
    }

    private static Message outcome(int code, String text) {
        return new Message().add("code", code).add("message", text == null || text.isEmpty() ? null : text);
    }

    private static int codeOf(Object status) throws Exception {
        return (Integer) Its.call(Its.call(status, "getCode"), "value");
    }

    private static Message outcome(Object status) throws Exception {
        return outcome(codeOf(status), (String) Its.call(status, "getDescription"));
    }

    /** The server said how it went. If that is all it said, it is in the headers of the answer. */
    private static void end(Call call, Headers trailers, Message outcome) {
        boolean hasHeaders = call.isAnswered();
        if (!hasHeaders) call.response(200, "", trailers, true);
        call.end(false, hasHeaders ? trailers.list : null, outcome);
    }

    // The messages

    /** By the .proto file: all that it needs, with itself. */
    private static final Attached<Map<String, byte[]>> FILES = new Attached<Map<String, byte[]>>();

    /** Those of other formats than protobuf can only be read by who they are for. */
    private static byte[] bytesOf(Object message) throws Exception {
        return message != null && Its.has(message, "toByteArray", 0) ? (byte[]) Its.call(message, "toByteArray") : null;
    }

    /** Only as much of it as is kept, once it is long. */
    private static void tell(Call call, boolean isRequest, Object message) throws Exception {
        if (message == null || !Its.has(message, "toByteArray", 0)) return;
        byte[] data;
        int size = Its.has(message, "getSerializedSize", 0) ? (Integer) Its.call(message, "getSerializedSize") : -1;
        final int wanted = isRequest ? call.wantedOfRequest(size) : call.wantedOfResponse(size);
        if (size < 0 || wanted == size) {
            data = bytesOf(message);
            size = data.length;
        } else {
            ByteArrayOutputStream start = new ByteArrayOutputStream(wanted) {
                @Override
                public synchronized void write(int one) {
                    if (count < wanted) super.write(one);
                }

                @Override
                public synchronized void write(byte[] more, int from, int length) {
                    super.write(more, from, Math.min(length, wanted - count));
                }
            };
            if (wanted > 0) Its.call(message, "writeTo", (OutputStream) start);
            data = start.toByteArray();
        }
        if (isRequest) call.requestBody(data, 0, size, typeOf(message));
        else call.responseBody(data, 0, size, typeOf(message));
    }

    /** The full name of its type. The .proto file with it is told before. Apps for Android go without. */
    private static String typeOf(Object message) throws Exception {
        if (!Its.has(message, "getDescriptorForType", 0)) return "";
        Object type = Its.call(message, "getDescriptorForType"), file = Its.call(type, "getFile");
        Map<String, byte[]> files = FILES.get(file);
        if (files == null) {
            files = new TreeMap<String, byte[]>();
            ArrayDeque<Object> todo = new ArrayDeque<Object>();
            for (Object next = file; next != null; next = todo.poll()) {
                String name = (String) Its.call(next, "getFullName");
                if (files.containsKey(name)) continue;
                files.put(name, bytesOf(Its.call(next, "toProto")));
                todo.addAll((List<?>) Its.call(next, "getDependencies"));
            }
            FILES.put(file, files);
        }
        Link.sendFiles(files);
        return (String) Its.call(type, "getFullName");
    }

    // The app's calls

    /** A channel can find its server before newCall() has returned. Then the real one is there first. */
    private static synchronized Rpc at(Object clientCall) {
        Rpc rpc = RPCS.get(clientCall);
        if (rpc == null) RPCS.put(clientCall, rpc = new Rpc());
        return rpc;
    }

    private static final Hook NEW_CALL = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            Rpc rpc = at(result);
            rpc.channel = self;
            rpc.method = args[0];
            rpc.options = args[1];
            return result;
        }
    };

    /** The first call of a channel waits until that knows where its server is. Then the real one takes over. */
    private static final Hook FOUND = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Rpc rpc = at(self);
            rpc.isReal = true;
            RPCS.put(args[0], rpc);
            return null;
        }
    };

    private static final Hook START = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = RPCS.get(self);
            if (rpc == null || rpc.method == null || rpc.call != null) return null;
            rpc.inbound = Context.inbound();
            Object authority = Its.call(rpc.options, "getAuthority");
            if (authority == null) authority = Its.call(rpc.channel, "authority");
            rpc.call = begin(rpc, "grpc", isSecure(rpc.channel, authority.toString()), authority, headersIn(args[1]), rpc.inbound, Lines.ofApp());
            return null;
        }
    };

    private static boolean isSecure(Object channel, String authority) {
        try {
            Object transport = Its.get(Its.get(channel, "this$0"), "transportFactory");
            // One that adds a token to each call.
            if (transport.getClass().getSimpleName().startsWith("CallCredentials")) transport = Its.get(transport, "delegate");
            if (transport.getClass().getSimpleName().startsWith("Netty")) return "https".equals(Its.call(Its.get(transport, "protocolNegotiator"), "scheme").toString());
            if (transport.getClass().getSimpleName().startsWith("OkHttp")) return Its.get(transport, "sslSocketFactory") != null;
        } catch (Exception error) {
            // It was different in older versions.
        }
        return authority.endsWith(":443");
    }

    private static final Hook SENT = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = RPCS.get(self);
            if (rpc != null && rpc.call != null) tell(rpc.call, true, args[0]);
            return null;
        }
    };

    private static final Hook ANSWERED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = RPCS.get(Its.get(self, "this$0"));
            if (rpc != null && rpc.call != null) rpc.call.response(200, "", headersIn(args[0]), true);
            return null;
        }
    };

    /** The library has something for the app, in a thread of a pool. */
    private static final Hook CALLBACK = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = RPCS.get(Its.get(Its.get(self, "this$1"), "this$0"));
            if (rpc == null || rpc.call == null) return null;
            Object[] before = {Context.enter(rpc.inbound), READING.get()};
            READING.set(rpc);
            return before;
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state == null) return result;
            Object[] before = (Object[]) state;
            Context.enter((Call) before[0]);
            READING.set((Rpc) before[1]);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            after(state, self, args, null);
        }
    };

    private static final Hook RECEIVED = new Hook() {
        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Exception {
            Rpc rpc = READING.get();
            if (rpc != null && rpc.method == self) tell(rpc.call, false, result);
            return result;
        }
    };

    private static final int CANCELLED = 1, DEADLINE_EXCEEDED = 4, UNAVAILABLE = 14;

    private static void finish(Call call, Object status, Object metadata) throws Exception {
        int code = codeOf(status);
        Headers trailers = metadata == null ? new Headers() : headersIn(metadata);
        boolean isOwn = code == CANCELLED || code == DEADLINE_EXCEEDED || code == UNAVAILABLE;
        if (!isOwn || !trailers.list.isEmpty()) {
            end(call, trailers, outcome(status));
        } else if (call.isAnswered()) {
            call.end(code == CANCELLED, null, outcome(status));
        } else {
            Throwable cause = (Throwable) Its.call(status, "getCause");
            Object text = Its.call(status, "getDescription");
            call.fail(code == DEADLINE_EXCEEDED ? "the deadline was over" : code == CANCELLED ? "the app canceled the call" : cause != null ? Call.describe(cause) : String.valueOf(text), outcome(status));
        }
    }

    /** What the app gets to know at the end. */
    private static final Hook CLOSED = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = RPCS.get(self);
            if (rpc != null && rpc.call != null) finish(rpc.call, args[1], args[2]);
            return null;
        }
    };

    /** Nobody may be there anymore whom the library could tell of the end. */
    private static final Hook CANCEL = new Hook() {
        @Override
        Object before(Object self, Object[] args) {
            Rpc rpc = RPCS.get(self);
            if (rpc == null || rpc.call == null) return null;
            Message outcome = outcome(CANCELLED, (String) args[0]);
            if (rpc.call.isAnswered()) rpc.call.end(true, null, outcome);
            else rpc.call.fail("the app canceled the call", outcome);
            return null;
        }
    };

    /** It is over before the channel knew where the server is. */
    private static final Hook GIVEN_UP = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = RPCS.get(self);
            if (rpc != null && rpc.call != null && !rpc.isReal) finish(rpc.call, args[0], null);
            return null;
        }
    };

    // Those that a server of the app gets

    private static Rpc of(Object serverCall) throws Exception {
        return RPCS.get(Its.get(serverCall, "stream"));
    }

    /** `startWrappedCall(name, …, headers, …)` has the app's interceptors run, and in older versions makes the call. */
    private static final Hook REQUEST = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Object stream, headers;
            Rpc rpc = new Rpc();
            if (args.length == 3) {
                Object call = Its.get(args[1], "call");
                rpc.method = Its.call(call, "getMethodDescriptor");
                stream = Its.get(call, "stream");
                headers = args[2];
            } else {
                rpc.method = Its.call(args[1], "getMethodDescriptor");
                stream = args[2];
                headers = args[3];
            }
            Class<?> library = Class.forName("io.grpc.Grpc", false, rpc.method.getClass().getClassLoader());
            boolean isSecure = Its.call(Its.call(stream, "getAttributes"), "get", library.getField("TRANSPORT_ATTR_SSL_SESSION").get(null)) != null;
            Object authority = Its.call(stream, "getAuthority");
            rpc.call = begin(rpc, "inbound", isSecure, authority == null ? "localhost" : authority, headersIn(headers), null, null);
            RPCS.put(stream, rpc);
            return new Object[] {rpc, Context.enter(rpc.call)};
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) {
            if (state != null) Context.enter((Call) ((Object[]) state)[1]);
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state == null) return;
            after(state, self, args, null);
            end(((Rpc) ((Object[]) state)[0]).call, new Headers(), outcome(UNKNOWN, Call.describe(error)));
        }
    };

    /** The app does something for it. */
    private static final Hook WORK = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = of(Its.get(self, "call"));
            return rpc == null ? null : new Object[] {rpc, Context.enter(rpc.call)};
        }

        @Override
        Object after(Object state, Object self, Object[] args, Object result) throws Exception {
            if (state == null) return result;
            Object[] before = (Object[]) state;
            Context.enter((Call) before[1]);
            // Of closed(status): the client is gone, or has got it all.
            if (args.length == 1 && Its.isA(args[0], "io.grpc.Status")) {
                Call call = ((Rpc) before[0]).call;
                if (call.isAnswered()) call.end(true, null, outcome(args[0]));
                else call.fail("the client canceled the call", outcome(args[0]));
            }
            return result;
        }

        @Override
        void failed(Object state, Object self, Object[] args, Throwable error) {
            if (state == null) return;
            Object[] before = (Object[]) state;
            Context.enter((Call) before[1]);
            end(((Rpc) before[0]).call, new Headers(), outcome(UNKNOWN, Call.describe(error)));
        }
    };

    private static final Hook ANSWER = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = of(self);
            if (rpc != null) rpc.call.response(200, "", headersIn(args[0]), true);
            return null;
        }
    };

    private static final Hook CLOSE = new Hook() {
        @Override
        Object before(Object self, Object[] args) throws Exception {
            Rpc rpc = of(self);
            if (rpc != null) end(rpc.call, headersIn(args[1]), outcome(args[0]));
            return null;
        }
    };
}
