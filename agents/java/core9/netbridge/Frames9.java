package netbridge;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

/** Since Java 9 the JDK has a way to get both at once. */
final class Frames9 extends Frames {
    private static final StackWalker WALKER = StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE);

    @Override
    List<Frame> walk() {
        final List<Frame> frames = new ArrayList<Frame>();
        WALKER.forEach(new Consumer<StackWalker.StackFrame>() {
            @Override
            public void accept(StackWalker.StackFrame frame) {
                frames.add(new Frame(frame.getDeclaringClass(), frame.getMethodName(), frame.getFileName(), frame.getLineNumber()));
            }
        });
        return frames;
    }
}
