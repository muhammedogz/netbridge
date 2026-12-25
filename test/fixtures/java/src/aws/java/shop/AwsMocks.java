package shop;

import java.time.Duration;
import software.amazon.awssdk.http.async.SdkAsyncHttpClient;
import software.amazon.awssdk.http.nio.netty.NettyNioAsyncHttpClient;

/** Those of `Mocks` that only this app has. */
public final class AwsMocks {
    private AwsMocks() {
    }

    public static Mocks.Client aws() {
        SdkAsyncHttpClient patient = NettyNioAsyncHttpClient.create(), impatient = NettyNioAsyncHttpClient.builder().readTimeout(Duration.ofMillis(300)).build();
        return (url, timeout) -> {
            AwsClients.Answer answer = new AwsClients.Answer(Integer.MAX_VALUE);
            AwsClients.wait(AwsClients.send(timeout < 1000 ? impatient : patient, AwsClients.to("POST", url), new AwsClients.Texts(true, "sent"), answer));
            AwsClients.wait(answer.done);
            return new Object[] {answer.response.statusCode(), answer.response.firstMatchingHeader("x-mock").orElse(null), url, answer.text()};
        };
    }
}
