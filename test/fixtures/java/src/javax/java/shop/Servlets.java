package shop;

import java.io.IOException;
import java.util.Collections;
import javax.servlet.AsyncContext;
import javax.servlet.DispatcherType;
import javax.servlet.ServletException;
import javax.servlet.http.HttpServlet;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;

/** An app of servlets. The one for `jakarta` is made from this one. */
public final class Servlets extends HttpServlet {
    static final String[] OWN = {"Echo", "Fails", "SendError", "Forward", "Async", "Dispatch", "Twice", "TimesOut", "AsyncFails"};

    @Override
    protected void service(HttpServletRequest request, HttpServletResponse response) throws ServletException, IOException {
        String what = request.getPathInfo() == null ? request.getServletPath().substring(1) : request.getPathInfo().substring(1), name = request.getHeader("X-Case");
        try {
            response.setHeader("X-Server", "one");
            if (request.getDispatcherType() == DispatcherType.ERROR) return;
            switch (what) {
                case "Echo":
                    response.getWriter().print(request.getReader().readLine() + Work.of("Here", name));
                    break;
                case "Fails":
                    Work.of("Here", name);
                    throw new IllegalStateException("oops");
                case "SendError":
                    Work.of("Here", name);
                    response.sendError(503, "not now");
                    break;
                case "Forward":
                    request.getRequestDispatcher("/Here").forward(request, response);
                    break;
                case "Async":
                    AsyncContext async = request.startAsync();
                    async.start(() -> answer(async, name));
                    break;
                case "Dispatch":
                    if (request.getDispatcherType() == DispatcherType.ASYNC) {
                        response.getWriter().print("again " + Work.of("Here", name));
                    } else {
                        AsyncContext again = request.startAsync();
                        later(again::dispatch);
                    }
                    break;
                case "Twice":
                    if (request.getDispatcherType() == DispatcherType.ASYNC) {
                        AsyncContext second = request.startAsync();
                        later(() -> answer(second, name));
                    } else {
                        AsyncContext first = request.startAsync();
                        later(first::dispatch);
                    }
                    break;
                case "TimesOut":
                    Work.of("Here", name);
                    request.startAsync().setTimeout(50);
                    break;
                case "AsyncFails":
                    AsyncContext fails = request.startAsync();
                    later(() -> {
                        try {
                            Work.of("Here", name);
                            ((HttpServletResponse) fails.getResponse()).sendError(502);
                        } catch (Exception error) {
                            error.printStackTrace();
                        }
                        fails.complete();
                    });
                    break;
                default:
                    response.setStatus(what.equals("None") ? 204 : 201);
                    String text = Work.of(what, name);
                    if (!what.equals("None")) response.getWriter().print(text);
            }
        } catch (RuntimeException | IOException | ServletException error) {
            throw error;
        } catch (Exception error) {
            throw new ServletException(error);
        }
    }

    private static void later(Runnable job) {
        new Thread(() -> {
            try {
                Thread.sleep(20);
            } catch (InterruptedException error) {
                return;
            }
            job.run();
        }).start();
    }

    private static void answer(AsyncContext async, String name) {
        try {
            async.getResponse().getWriter().print("later " + Work.of("Pool", name));
        } catch (Exception error) {
            error.printStackTrace();
        }
        async.complete();
    }
}
