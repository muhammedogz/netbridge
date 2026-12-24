package shop;

import com.google.protobuf.ByteString;
import com.google.protobuf.util.JsonFormat;
import io.grpc.CallOptions;
import io.grpc.ClientCall;
import io.grpc.ClientInterceptor;
import io.grpc.Deadline;
import io.grpc.EquivalentAddressGroup;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.Metadata;
import io.grpc.NameResolver;
import io.grpc.NameResolverProvider;
import io.grpc.NameResolverRegistry;
import io.grpc.Server;
import io.grpc.ServerBuilder;
import io.grpc.ServerCall;
import io.grpc.ServerCallHandler;
import io.grpc.ServerInterceptor;
import io.grpc.ServerInterceptors;
import io.grpc.Status;
import io.grpc.StatusOr;
import io.grpc.inprocess.InProcessChannelBuilder;
import io.grpc.inprocess.InProcessServerBuilder;
import io.grpc.okhttp.OkHttpChannelBuilder;
import io.grpc.stub.MetadataUtils;
import io.grpc.stub.StreamObserver;
import java.net.InetSocketAddress;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.TreeSet;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import shop.v1.ShopGrpc;
import shop.v1.ShopOuterClass.Kind;
import shop.v1.ShopOuterClass.Price;
import shop.v1.ShopOuterClass.Product;
import shop.v1.ShopOuterClass.ProductRequest;
import shop.v1.ShopOuterClass.Summary;

/** The cases with gRPC. The name of the case is in the metadata of each call. */
final class Shops {
    private static final Metadata.Key<String> CASE = Metadata.Key.of("x-case", Metadata.ASCII_STRING_MARSHALLER);
    private static final Metadata.Key<String> SERVER = Metadata.Key.of("x-server", Metadata.ASCII_STRING_MARSHALLER);
    private static final Metadata.Key<String> TOOK = Metadata.Key.of("x-took", Metadata.ASCII_STRING_MARSHALLER);
    private static final Metadata.Key<String> REASON = Metadata.Key.of("x-reason", Metadata.ASCII_STRING_MARSHALLER);
    private static final Metadata.Key<byte[]> BINARY = Metadata.Key.of("x-bin", Metadata.BINARY_BYTE_MARSHALLER);
    private static final io.grpc.Context.Key<String> NAME = io.grpc.Context.key("name");

    private Shops() {
    }

    private static final class Service extends ShopGrpc.ShopImplBase {
        @Override
        public void getProduct(ProductRequest request, StreamObserver<Product> response) {
            work(request);
            if (request.getId().equals("none")) {
                Metadata trailers = new Metadata();
                trailers.put(REASON, "unknown");
                response.onError(Status.NOT_FOUND.withDescription("no such product: ü").asRuntimeException(trailers));
                return;
            }
            if (request.getId().equals("oops")) throw new IllegalStateException("oops");
            if (request.getId().equals("late")) return;
            response.onNext(Product.newBuilder().setId(request.getId()).setName("Shoe ü").setPrice(Price.newBuilder().setCents(9007199254740993L).setCurrency("EUR"))
                .addTags("new").addTags("red").setKind(Kind.SHOE).setWeight(0.5).setImage(ByteString.copyFrom(new byte[] {0, -1})).putSizes("m", 3).build());
            response.onCompleted();
        }

        private static void work(Object request) {
            try {
                Work.call(NAME.get());
            } catch (Exception error) {
                throw new IllegalStateException(error);
            }
        }

        @Override
        public void listProducts(ProductRequest request, StreamObserver<Product> response) {
            for (int i = 1; i <= 2; i++) {
                work(request);
                response.onNext(Product.newBuilder().setId("" + i).build());
                if (request.getId().equals("all")) return;
            }
            response.onCompleted();
        }

        @Override
        public StreamObserver<Product> addProducts(StreamObserver<Summary> response) {
            return new Received() {
                int count;

                @Override
                public void onNext(Product product) {
                    count++;
                }

                @Override
                public void onCompleted() {
                    work(null);
                    response.onNext(Summary.newBuilder().setCount(count).build());
                    response.onCompleted();
                }
            };
        }

        @Override
        public StreamObserver<Product> chat(StreamObserver<Product> response) {
            return new Received() {
                @Override
                public void onNext(Product product) {
                    response.onNext(product);
                }

                @Override
                public void onCompleted() {
                    response.onCompleted();
                }
            };
        }
    }

    private abstract static class Received implements StreamObserver<Product> {
        @Override
        public void onError(Throwable error) {
        }
    }

    /** Adds to each answer what isn't a message. */
    private static final ServerInterceptor METADATA = new ServerInterceptor() {
        @Override
        public <A, B> ServerCall.Listener<A> interceptCall(ServerCall<A, B> call, Metadata headers, ServerCallHandler<A, B> next) {
            ServerCall<A, B> own = new io.grpc.ForwardingServerCall.SimpleForwardingServerCall<A, B>(call) {
                @Override
                public void sendHeaders(Metadata answer) {
                    answer.put(SERVER, "one");
                    answer.put(BINARY, new byte[] {0, -1});
                    super.sendHeaders(answer);
                }

                @Override
                public void close(Status status, Metadata trailers) {
                    trailers.put(TOOK, "3ms");
                    super.close(status, trailers);
                }
            };
            return io.grpc.Contexts.interceptCall(io.grpc.Context.current().withValue(NAME, headers.get(CASE)), own, headers, next);
        }
    };

    private static ShopGrpc.ShopBlockingStub stub(ManagedChannel channel, String name) {
        return ShopGrpc.newBlockingStub(channel).withInterceptors(metadata(name));
    }

    private static ClientInterceptor metadata(String name) {
        Metadata metadata = new Metadata();
        metadata.put(CASE, name);
        metadata.put(BINARY, new byte[] {0, -1});
        return MetadataUtils.newAttachHeadersInterceptor(metadata);
    }

    private static Server server;

    private static synchronized String target() throws Exception {
        if (server == null) server = ServerBuilder.forPort(0).addService(ServerInterceptors.intercept(new Service(), METADATA)).build().start();
        return "localhost:" + server.getPort();
    }

    private interface Use {
        Object with(ManagedChannel channel) throws Exception;
    }

    private static Object with(ManagedChannelBuilder<?> builder, Use use) throws Exception {
        ManagedChannel channel = builder.usePlaintext().build();
        try {
            return use.with(channel);
        } finally {
            channel.shutdown().awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    private static String errorOf(Cases.Case one) {
        try {
            return "no error: " + one.run();
        } catch (Exception error) {
            Metadata trailers = Status.trailersFromThrowable(error);
            return Cases.error(error) + (trailers == null || trailers.get(REASON) == null ? "" : " " + trailers.get(REASON));
        }
    }

    private static String json(Product product) throws Exception {
        return JsonFormat.printer().omittingInsignificantWhitespace().print(product);
    }

    private static Object unary(ManagedChannel channel, String name) throws Exception {
        AtomicReference<Metadata> headers = new AtomicReference<>(), trailers = new AtomicReference<>();
        ShopGrpc.ShopBlockingStub shop = stub(channel, name);
        Product product = shop.withInterceptors(MetadataUtils.newCaptureMetadataInterceptor(headers, trailers)).getProduct(ProductRequest.newBuilder().setId("7").build());
        return new Object[] {
            json(product), headers.get().get(SERVER), Arrays.toString(headers.get().get(BINARY)), new TreeSet<>(trailers.get().keys()),
            errorOf(() -> shop.getProduct(ProductRequest.newBuilder().setId("none").build())),
            errorOf(() -> shop.getProduct(ProductRequest.newBuilder().setId("oops").build())),
            json(ShopGrpc.newFutureStub(channel).withInterceptors(metadata(name)).getProduct(ProductRequest.newBuilder().setId("8").build()).get()),
        };
    }

    static Object grpcUnary() throws Exception {
        return with(ManagedChannelBuilder.forTarget(target()), (channel) -> unary(channel, "grpcUnary"));
    }

    static Object grpcOkHttp() throws Exception {
        return with(OkHttpChannelBuilder.forTarget(target()), (channel) -> unary(channel, "grpcOkHttp"));
    }

    static Object grpcInProcess() throws Exception {
        Server inside = InProcessServerBuilder.forName("shop").addService(ServerInterceptors.intercept(new Service(), METADATA)).build().start();
        try {
            return with(InProcessChannelBuilder.forName("shop"), (channel) -> unary(channel, "grpcInProcess"));
        } finally {
            inside.shutdown();
        }
    }

    static Object grpcStreams() throws Exception {
        return with(ManagedChannelBuilder.forTarget(target()), (channel) -> {
            List<String> seen = new ArrayList<>();
            ShopGrpc.ShopBlockingStub shop = stub(channel, "grpcStreams");
            for (Iterator<Product> list = shop.listProducts(ProductRequest.getDefaultInstance()); list.hasNext(); ) seen.add(list.next().getId());
            io.grpc.Context.CancellableContext some = io.grpc.Context.current().withCancellation();
            some.call(() -> seen.add("only " + shop.listProducts(ProductRequest.newBuilder().setId("all").build()).next().getId()));
            some.cancel(null);

            ShopGrpc.ShopStub later = ShopGrpc.newStub(channel).withInterceptors(metadata("grpcStreams"));
            CountDownLatch done = new CountDownLatch(2);
            List<String> added = new ArrayList<>(), back = new ArrayList<>();
            StreamObserver<Product> add = later.addProducts(new StreamObserver<Summary>() {
                @Override
                public void onNext(Summary summary) {
                    added.add("" + summary.getCount());
                }

                @Override
                public void onError(Throwable error) {
                    added.add(error.toString());
                    done.countDown();
                }

                @Override
                public void onCompleted() {
                    done.countDown();
                }
            });
            StreamObserver<Product> chat = later.chat(new StreamObserver<Product>() {
                @Override
                public void onNext(Product product) {
                    back.add(product.getId());
                }

                @Override
                public void onError(Throwable error) {
                    back.add(error.toString());
                    done.countDown();
                }

                @Override
                public void onCompleted() {
                    done.countDown();
                }
            });
            for (String id : new String[] {"1", "2"}) {
                add.onNext(Product.newBuilder().setId(id).build());
                chat.onNext(Product.newBuilder().setId(id).build());
            }
            add.onCompleted();
            chat.onCompleted();
            done.await(10, TimeUnit.SECONDS);
            seen.addAll(added);
            seen.addAll(back);
            return seen;
        });
    }

    /** What an app does in the thread that an answer comes in. */
    static Object grpcAsync() throws Exception {
        return with(ManagedChannelBuilder.forTarget(target()), (channel) -> {
            CountDownLatch done = new CountDownLatch(1);
            List<String> seen = new ArrayList<>();
            ShopGrpc.newStub(channel).withInterceptors(metadata("grpcAsync")).getProduct(ProductRequest.newBuilder().setId("7").build(), new StreamObserver<Product>() {
                @Override
                public void onNext(Product product) {
                    seen.add(product.getId());
                }

                @Override
                public void onError(Throwable error) {
                    seen.add(error.toString());
                    done.countDown();
                }

                @Override
                public void onCompleted() {
                    seen.add("completed");
                    done.countDown();
                }
            });
            done.await(10, TimeUnit.SECONDS);
            return seen;
        });
    }

    /** How long it has waited is in the message. */
    private static String withoutTimes(String text) {
        return text.replaceAll("(after|by) [-\\d.]+n?s.*", "$1 a while");
    }

    static Object grpcTooLate() throws Exception {
        return with(ManagedChannelBuilder.forTarget(target()), (channel) ->
            withoutTimes(errorOf(() -> stub(channel, "grpcTooLate").withDeadlineAfter(700, TimeUnit.MILLISECONDS).getProduct(ProductRequest.newBuilder().setId("late").build()))));
    }

    static Object grpcRefused() throws Exception {
        return with(ManagedChannelBuilder.forTarget("127.0.0.1:9"), (channel) -> errorOf(() -> stub(channel, "grpcRefused").getProduct(ProductRequest.newBuilder().setId("7").build())));
    }

    /** Knows where a server is when it is told, or never. */
    private static final class Told extends NameResolverProvider {
        private final String scheme;
        private NameResolver.Listener2 channel;

        Told(String scheme) {
            this.scheme = scheme;
            NameResolverRegistry.getDefaultRegistry().register(this);
        }

        void tell(int port) {
            NameResolver.Listener2 one = channel;
            channel = null;
            EquivalentAddressGroup server = new EquivalentAddressGroup(new InetSocketAddress("127.0.0.1", port));
            if (one != null) one.onResult(NameResolver.ResolutionResult.newBuilder().setAddressesOrError(StatusOr.fromValue(Arrays.asList(server))).build());
        }

        @Override
        public NameResolver newNameResolver(URI target, NameResolver.Args args) {
            return new NameResolver() {
                @Override
                public String getServiceAuthority() {
                    return "shop.test";
                }

                @Override
                public void start(Listener2 listener) {
                    channel = listener;
                }

                @Override
                public void shutdown() {
                }
            };
        }

        @Override
        protected boolean isAvailable() {
            return true;
        }

        @Override
        protected int priority() {
            return 5;
        }

        @Override
        public String getDefaultScheme() {
            return scheme;
        }
    }

    /** The channel finds the server while it still makes the call. */
    static Object grpcFoundSoon() throws Exception {
        Told told = new Told("soon");
        int port = Integer.parseInt(target().substring(target().lastIndexOf(':') + 1));
        // The one place where something of the app runs in there.
        Deadline deadline = Deadline.after(10, TimeUnit.SECONDS, new Deadline.Ticker() {
            @Override
            public long nanoTime() {
                told.tell(port);
                return System.nanoTime();
            }
        });
        return with(ManagedChannelBuilder.forTarget("soon:///shop"), (channel) -> stub(channel, "grpcFoundSoon").withDeadline(deadline).getProduct(ProductRequest.newBuilder().setId("7").build()).getName());
    }

    /** Given up before the channel has found the server. */
    static Object grpcCancelled() throws Exception {
        new Told("never");
        return with(ManagedChannelBuilder.forTarget("never:///shop"), (channel) -> {
            ClientCall<ProductRequest, Product> call = channel.newCall(ShopGrpc.getGetProductMethod(), CallOptions.DEFAULT);
            CountDownLatch done = new CountDownLatch(1);
            List<String> seen = new ArrayList<>();
            Metadata headers = new Metadata();
            headers.put(CASE, "grpcCancelled");
            call.start(new ClientCall.Listener<Product>() {
                @Override
                public void onClose(Status status, Metadata trailers) {
                    seen.add(status.getCode() + " " + status.getDescription());
                    done.countDown();
                }
            }, headers);
            call.cancel("not needed", null);
            done.await(10, TimeUnit.SECONDS);
            return seen;
        });
    }
}
