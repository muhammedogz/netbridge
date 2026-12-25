// Calls with grpc-go and with golang.org/x/net/http2. The servers are in here
// too. Each case prints what the app gets to see, which has to be the same with
// netbridge and without.
package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime/debug"
	"strings"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	pb "google.golang.org/grpc/interop/grpc_testing"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

type server struct {
	pb.UnimplementedTestServiceServer
}

func payload(text string) *pb.Payload { return &pb.Payload{Body: []byte(text)} }

func get(path string) {
	response, err := http.Get(os.Getenv("ORIGIN") + path)
	if err == nil {
		io.Copy(io.Discard, response.Body)
		response.Body.Close()
	}
}

func (server) UnaryCall(ctx context.Context, request *pb.SimpleRequest) (*pb.SimpleResponse, error) {
	md, _ := metadata.FromIncomingContext(ctx)
	if request.ResponseSize == 5 {
		grpc.SetTrailer(ctx, metadata.Pairs("x-took", "3ms"))
		return nil, status.Error(codes.NotFound, "no such size: ü")
	}
	if request.ResponseSize == 6 {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	get("/json?case=from_grpc")
	grpc.SetHeader(ctx, metadata.Pairs("x-server", "one"))
	return &pb.SimpleResponse{Payload: payload(string(request.Payload.GetBody())), Username: strings.Join(md["x-user"], ",")}, nil
}

func (server) StreamingOutputCall(request *pb.StreamingOutputCallRequest, stream grpc.ServerStreamingServer[pb.StreamingOutputCallResponse]) error {
	get("/json?case=from_stream")
	for i := range request.ResponseParameters {
		// Three are for the client that goes away after the first.
		if i == 1 && len(request.ResponseParameters) == 3 {
			<-stream.Context().Done()
		}
		if err := stream.Send(&pb.StreamingOutputCallResponse{Payload: payload(fmt.Sprint(i))}); err != nil {
			return err
		}
	}
	return nil
}

func (server) StreamingInputCall(stream grpc.ClientStreamingServer[pb.StreamingInputCallRequest, pb.StreamingInputCallResponse]) error {
	size := 0
	for {
		request, err := stream.Recv()
		if err == io.EOF {
			return stream.SendAndClose(&pb.StreamingInputCallResponse{AggregatedPayloadSize: int32(size)})
		}
		if err != nil {
			return err
		}
		size += len(request.Payload.Body)
	}
}

func show(message proto.Message, err error) string {
	if err != nil {
		return fmt.Sprintf("%T %v %v", err, status.Code(err), status.Convert(err).Message())
	}
	text, _ := protojson.Marshal(message)
	return strings.ReplaceAll(string(text), " ", "")
}

func main() {
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, module := range info.Deps {
			fmt.Println(module.Path, module.Version, module.Sum, module.Replace)
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	rpcs := grpc.NewServer()
	pb.RegisterTestServiceServer(rpcs, server{})
	go rpcs.Serve(listener)
	conn, err := grpc.NewClient(listener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		panic(err)
	}
	client := pb.NewTestServiceClient(conn)
	ctx := metadata.AppendToOutgoingContext(context.Background(), "x-user", "ada", "x-raw-bin", "\x00\xff")

	var headers metadata.MD
	message, err := client.UnaryCall(ctx, &pb.SimpleRequest{Payload: payload("hello"), ResponseType: pb.PayloadType_COMPRESSABLE}, grpc.Header(&headers))
	fmt.Println("unary", show(message, err), headers["x-server"])
	message, err = client.UnaryCall(ctx, &pb.SimpleRequest{ResponseSize: 5})
	fmt.Println("not found", show(message, err))
	short, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	_, err = client.UnaryCall(short, &pb.SimpleRequest{ResponseSize: 6})
	cancel()
	fmt.Println("too late", status.Code(err)) // the message depends on who gives up first

	down, err := client.StreamingOutputCall(ctx, &pb.StreamingOutputCallRequest{ResponseParameters: []*pb.ResponseParameters{{Size: 1}, {Size: 2}}})
	for err == nil {
		var part *pb.StreamingOutputCallResponse
		if part, err = down.Recv(); err == nil {
			fmt.Println("part", show(part, nil))
		}
	}
	fmt.Println("down", err)
	up, _ := client.StreamingInputCall(ctx)
	up.Send(&pb.StreamingInputCallRequest{Payload: payload("abc")})
	up.Send(&pb.StreamingInputCallRequest{Payload: payload("de")})
	sum, err := up.CloseAndRecv()
	fmt.Println("up", show(sum, err))
	given, cancel := context.WithCancel(ctx)
	down, _ = client.StreamingOutputCall(given, &pb.StreamingOutputCallRequest{ResponseParameters: make([]*pb.ResponseParameters, 3)})
	down.Recv()
	cancel()
	for err = nil; err == nil; _, err = down.Recv() {
	}
	// One that is still open as its connection closes.
	left, _ := client.StreamingInputCall(ctx)
	left.Send(&pb.StreamingInputCallRequest{Payload: payload("f")})
	conn.Close()
	_, err = left.CloseAndRecv()
	fmt.Println("left open", err != nil) // whether it is the call or the connection that ends first
	rpcs.Stop()

	nobody, _ := grpc.NewClient("127.0.0.1:1", grpc.WithTransportCredentials(insecure.NewCredentials()))
	message, err = pb.NewTestServiceClient(nobody).UnaryCall(ctx, &pb.SimpleRequest{})
	fmt.Println("refused", show(message, err))
	nobody.Close()

	// HTTP/2 without TLS, as Connect does it.
	web := httptest.NewServer(h2c.NewHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		get("/json?case=from_h2c")
		w.WriteHeader(201)
		fmt.Fprint(w, r.Proto, " ", string(body))
	}), &http2.Server{}))
	two := &http.Client{Transport: &http2.Transport{AllowHTTP: true, DialTLSContext: func(ctx context.Context, network, address string, _ *tls.Config) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, address)
	}}}
	for i := 0; i < 2; i++ {
		response, err := two.Post(web.URL+"/h2c", "text/plain", strings.NewReader("ab"))
		if err != nil {
			fmt.Println("h2c", err)
			continue
		}
		body, err := io.ReadAll(response.Body)
		response.Body.Close()
		fmt.Println("h2c", response.Status, string(body), err)
	}
	two.CloseIdleConnections()
	web.Close()
}
