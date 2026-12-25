// netbridge: the calls that an app makes with grpc-go, and those that its
// servers get. src/go-overlay.ts adds this file to google.golang.org/grpc,
// which reports all of that by itself to a stats.Handler.

package grpc

import (
	"context"
	"encoding/base64"
	"net"
	"net/http/netbridge"
	"sort"
	"strings"
	"sync"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/peer"
	"google.golang.org/grpc/stats"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func init() {
	if netbridge.On {
		globalDialOptions = append(globalDialOptions, WithStatsHandler(nbCalls{}), WithChainUnaryInterceptor(nbInvoke), WithChainStreamInterceptor(nbOpen))
		globalServerOptions = append(globalServerOptions, StatsHandler(nbRequests{}), ChainUnaryInterceptor(nbHandle), ChainStreamInterceptor(nbHandleStream))
	}
}

// What the context of a call has: where it goes to and where it comes from, and then the call itself.
type (
	nbOriginKey struct{}
	nbCallKey   struct{}
)

type nbOrigin struct {
	url   string
	lines *netbridge.Lines
}

type nbCall struct {
	*netbridge.Call
	origin   nbOrigin
	parent   *netbridge.Inbound
	lock     sync.Mutex
	headers  []netbridge.Header
	trailers []netbridge.Header
}

// Metadata as headers. Values of names that end with -bin are bytes.
func nbPairs(md metadata.MD) []netbridge.Header {
	pairs := []netbridge.Header{}
	for name, values := range md {
		if name == "content-type" || strings.HasPrefix(name, ":") {
			continue
		}
		for _, value := range values {
			if strings.HasSuffix(name, "-bin") {
				value = base64.StdEncoding.EncodeToString([]byte(value))
			}
			pairs = append(pairs, netbridge.Header{name, value})
		}
	}
	sort.SliceStable(pairs, func(i, j int) bool { return pairs[i][0] < pairs[j][0] })
	return pairs
}

func nbHeaders(md metadata.MD) []netbridge.Header {
	return append([]netbridge.Header{{"content-type", "application/grpc"}}, nbPairs(md)...)
}

func nbURL(isSecure bool, host, method string) string {
	scheme, port := "http://", ":80"
	if isSecure {
		scheme, port = "https://", ":443"
	}
	return scheme + strings.TrimSuffix(host, port) + "/" + strings.TrimPrefix(method, "/")
}

func nbOutcome(err error) *netbridge.Outcome {
	how := status.Convert(err)
	return &netbridge.Outcome{Code: int(how.Code()), Message: how.Message()}
}

// ---------------------------------------------------------------------------
// Calls of the app
// ---------------------------------------------------------------------------

func nbInvoke(ctx context.Context, method string, req, reply any, cc *ClientConn, invoker UnaryInvoker, opts ...CallOption) error {
	return invoker(nbFrom(ctx, cc, method), method, req, reply, cc, opts...)
}

func nbOpen(ctx context.Context, desc *StreamDesc, cc *ClientConn, method string, streamer Streamer, opts ...CallOption) (ClientStream, error) {
	return streamer(nbFrom(ctx, cc, method), desc, cc, method, opts...)
}

func nbFrom(ctx context.Context, cc *ClientConn, method string) (with context.Context) {
	with = ctx
	defer netbridge.Quiet()
	if !netbridge.IsOn() {
		return ctx
	}
	isSecure := true
	if creds := cc.dopts.copts.TransportCredentials; creds != nil {
		isSecure = creds.Info().SecurityProtocol != "insecure"
	}
	return context.WithValue(ctx, nbOriginKey{}, nbOrigin{nbURL(isSecure, cc.authority, method), netbridge.Here()})
}

type nbCalls struct{}

func (nbCalls) TagConn(ctx context.Context, _ *stats.ConnTagInfo) context.Context { return ctx }
func (nbCalls) HandleConn(context.Context, stats.ConnStats)                       {}

func (nbCalls) TagRPC(ctx context.Context, info *stats.RPCTagInfo) (with context.Context) {
	with = ctx
	defer netbridge.Quiet()
	if !netbridge.IsOn() {
		return ctx
	}
	origin, ok := ctx.Value(nbOriginKey{}).(nbOrigin)
	if !ok {
		origin = nbOrigin{nbURL(false, "unknown", info.FullMethodName), netbridge.Here()}
	}
	return context.WithValue(ctx, nbCallKey{}, &nbCall{origin: origin, parent: netbridge.InboundIn(ctx)})
}

func (nbCalls) HandleRPC(ctx context.Context, what stats.RPCStats) {
	defer netbridge.Quiet()
	call, _ := ctx.Value(nbCallKey{}).(*nbCall)
	if call == nil {
		return
	}
	call.lock.Lock()
	defer call.lock.Unlock()
	if begin, ok := what.(*stats.Begin); ok {
		call.Call = netbridge.Begin(netbridge.Start{
			Source: "grpc", Method: "POST", URL: call.origin.url, Headers: nbHeaders(nil), Stack: call.origin.lines, Parent: call.parent,
			RequestStream: begin.IsClientStream, ResponseStream: begin.IsServerStream,
		})
	}
	if call.Call == nil {
		return
	}
	switch what := what.(type) {
	case *stats.OutHeader:
		call.Request("", nbHeaders(what.Header))
	case *stats.OutPayload:
		nbMessage(call.Call, true, what.Payload, what.Length)
	case *stats.InHeader:
		call.Response(200, "", nbHeaders(what.Header), true, false, -1, false)
	case *stats.InPayload:
		nbMessage(call.Call, false, what.Payload, what.Length)
	case *stats.InTrailer:
		// Never nil from here on, as there was an answer.
		call.trailers = nbPairs(what.Trailer)
	case *stats.End:
		if what.Error == nil || call.trailers != nil || call.IsAnswered() {
			call.End(status.Code(what.Error) == codes.Canceled, call.trailers, nbOutcome(what.Error))
		} else {
			how := nbOutcome(what.Error)
			call.Fail(how.Message, nil, how)
		}
	}
}

// ---------------------------------------------------------------------------
// Requests that a server of the app gets
// ---------------------------------------------------------------------------

type nbRequests struct{}

func (nbRequests) TagConn(ctx context.Context, _ *stats.ConnTagInfo) context.Context { return ctx }
func (nbRequests) HandleConn(context.Context, stats.ConnStats)                       {}

func (nbRequests) TagRPC(ctx context.Context, _ *stats.RPCTagInfo) (with context.Context) {
	with = ctx
	defer netbridge.Quiet()
	if !netbridge.IsOn() {
		return ctx
	}
	inbound := &netbridge.Inbound{}
	with = context.WithValue(ctx, netbridge.InboundKey{}, inbound)
	return context.WithValue(with, nbCallKey{}, &nbCall{parent: inbound})
}

func (nbRequests) HandleRPC(ctx context.Context, what stats.RPCStats) {
	defer netbridge.Quiet()
	request, _ := ctx.Value(nbCallKey{}).(*nbCall)
	if request == nil {
		return
	}
	request.lock.Lock()
	defer request.lock.Unlock()
	switch what := what.(type) {
	case *stats.InHeader:
		host := "localhost"
		if authority := what.Header[":authority"]; len(authority) > 0 {
			host = authority[0]
		}
		if address, ok := what.LocalAddr.(*net.TCPAddr); ok {
			netbridge.Listens(address.Port)
		}
		from, _ := peer.FromContext(ctx)
		isSecure := from != nil && from.AuthInfo != nil && from.AuthInfo.AuthType() != "insecure"
		request.Call = netbridge.Begin(netbridge.Start{
			Source: "inbound", Method: "POST", URL: nbURL(isSecure, host, what.FullMethod), Headers: nbHeaders(what.Header), HTTP2: true,
		})
		request.parent.Call = request.Call
	case *stats.OutHeader:
		request.headers = nbHeaders(what.Header)
	case *stats.OutTrailer:
		request.trailers = nbPairs(what.Trailer)
	case *stats.End:
		if request.Call != nil {
			request.Response(200, "", request.headers, true, false, -1, false)
			request.End(false, request.trailers, nbOutcome(what.Error))
		}
	}
}

func nbHandle(ctx context.Context, req any, _ *UnaryServerInfo, handler UnaryHandler) (any, error) {
	defer netbridge.Enter(netbridge.Enter(netbridge.InboundIn(ctx)))
	return handler(ctx, req)
}

func nbHandleStream(srv any, stream ServerStream, _ *StreamServerInfo, handler StreamHandler) error {
	defer netbridge.Enter(netbridge.Enter(netbridge.InboundIn(stream.Context())))
	return handler(srv, stream)
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

func nbMessage(call *netbridge.Call, isRequest bool, payload any, size int) {
	message, ok := payload.(proto.Message)
	if !ok {
		call.Message(isRequest, nil, size, "")
		return
	}
	data, err := proto.MarshalOptions{AllowPartial: true}.Marshal(message)
	if err != nil {
		call.Message(isRequest, nil, size, "")
		return
	}
	kind := message.ProtoReflect().Descriptor()
	files := map[string]protoreflect.FileDescriptor{}
	var names []string
	nbFiles(kind.ParentFile(), files, &names)
	netbridge.Types(names, func(name string) []byte { return nbFile(files[name]) })
	call.Message(isRequest, data, len(data), string(kind.FullName()))
}

func nbFiles(file protoreflect.FileDescriptor, files map[string]protoreflect.FileDescriptor, names *[]string) {
	if file == nil || file.IsPlaceholder() || files[file.Path()] != nil {
		return
	}
	files[file.Path()] = file
	*names = append(*names, file.Path())
	for i := 0; i < file.Imports().Len(); i++ {
		nbFiles(file.Imports().Get(i).FileDescriptor, files, names)
	}
}

// The file as a FileDescriptorProto, with what the collector looks at. The
// package that makes a whole one isn't there in each app that has a vendor folder.
func nbFile(file protoreflect.FileDescriptor) []byte {
	out := nbText(nil, 1, file.Path())
	out = nbText(out, 2, string(file.Package()))
	out = nbTypes(out, 4, file.Messages())
	out = nbEnums(out, 5, file.Enums())
	return nbFields(out, 7, file.Extensions())
}

func nbText(out []byte, number protowire.Number, text string) []byte {
	return protowire.AppendString(protowire.AppendTag(out, number, protowire.BytesType), text)
}

func nbNumber(out []byte, number protowire.Number, value int64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(out, number, protowire.VarintType), uint64(value))
}

func nbTypes(out []byte, number protowire.Number, types protoreflect.MessageDescriptors) []byte {
	for i := 0; i < types.Len(); i++ {
		kind := types.Get(i)
		one := nbText(nil, 1, string(kind.Name()))
		one = nbFields(one, 2, kind.Fields())
		one = nbTypes(one, 3, kind.Messages())
		one = nbEnums(one, 4, kind.Enums())
		one = nbFields(one, 6, kind.Extensions())
		if kind.IsMapEntry() {
			one = nbText(one, 7, string(nbNumber(nil, 7, 1)))
		}
		out = nbText(out, number, string(one))
	}
	return out
}

func nbEnums(out []byte, number protowire.Number, enums protoreflect.EnumDescriptors) []byte {
	for i := 0; i < enums.Len(); i++ {
		one := nbText(nil, 1, string(enums.Get(i).Name()))
		for j, values := 0, enums.Get(i).Values(); j < values.Len(); j++ {
			value := nbNumber(nbText(nil, 1, string(values.Get(j).Name())), 2, int64(values.Get(j).Number()))
			one = nbText(one, 2, string(value))
		}
		out = nbText(out, number, string(one))
	}
	return out
}

// Those of a message, or extensions.
func nbFields(out []byte, number protowire.Number, fields interface {
	Len() int
	Get(int) protoreflect.FieldDescriptor
}) []byte {
	for i := 0; i < fields.Len(); i++ {
		field := fields.Get(i)
		one := nbText(nil, 1, string(field.Name()))
		if field.IsExtension() {
			one = nbText(one, 2, "."+string(field.ContainingMessage().FullName()))
		}
		one = nbNumber(one, 3, int64(field.Number()))
		one = nbNumber(one, 4, int64(field.Cardinality()))
		one = nbNumber(one, 5, int64(field.Kind()))
		if field.Message() != nil {
			one = nbText(one, 6, "."+string(field.Message().FullName()))
		} else if field.Enum() != nil {
			one = nbText(one, 6, "."+string(field.Enum().FullName()))
		}
		out = nbText(out, number, string(one))
	}
	return out
}
