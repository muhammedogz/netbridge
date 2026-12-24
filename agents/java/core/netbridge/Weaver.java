package netbridge;

import java.lang.instrument.ClassFileTransformer;
import java.security.ProtectionDomain;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import netbridge.asm.ClassReader;
import netbridge.asm.ClassVisitor;
import netbridge.asm.ClassWriter;
import netbridge.asm.Label;
import netbridge.asm.MethodVisitor;
import netbridge.asm.Opcodes;
import netbridge.asm.Type;

/**
 * Puts hooks into methods while their classes are loaded. The methods keep their names and there are no new ones, so
 * that stack traces look as they did.
 */
final class Weaver implements ClassFileTransformer {
    /** A method that gets a hook. */
    private static final class Spot {
        final String method;
        /** All that have this in their descriptor. */
        final String signature;
        /** Or -1, for one that runs jobs: before each `job.run()` in there it tells which one that is. */
        final int hook;

        Spot(String method, String signature, int hook) {
            this.method = method;
            this.signature = signature;
            this.hook = hook;
        }
    }

    private final Map<String, List<Spot>> spots = new HashMap<String, List<Spot>>();

    /** `type` has slashes. `signature` is a part of the method's descriptor, such as "(Ljava/net/URL;". */
    Weaver add(String type, String method, String signature, Hook hook) {
        return add(type, new Spot(method, signature, Hooks.add(hook)));
    }

    /** Has a method that runs jobs tell which one is next. */
    Weaver addRunner(String type, String method) {
        return add(type, new Spot(method, "", -1));
    }

    private Weaver add(String type, Spot spot) {
        List<Spot> list = spots.get(type);
        if (list == null) spots.put(type, list = new ArrayList<Spot>());
        list.add(spot);
        return this;
    }

    boolean knows(String type) {
        return spots.containsKey(type.replace('.', '/'));
    }

    @Override
    public byte[] transform(ClassLoader loader, String type, Class<?> already, ProtectionDomain domain, byte[] code) {
        final List<Spot> list = type == null ? null : spots.get(type);
        if (list == null) return null;
        try {
            // Some class loaders ask the bootstrap loader for nothing but java.*. The classes in there stay as they are.
            if (loader != null && Class.forName("netbridge.Hooks", false, loader) != Hooks.class) return null;
            final ClassReader reader = new ClassReader(code);
            ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_MAXS);
            final int version = reader.readUnsignedShort(6);
            reader.accept(new ClassVisitor(Opcodes.ASM9, writer) {
                @Override
                public MethodVisitor visitMethod(int access, String name, String descriptor, String signature, String[] exceptions) {
                    MethodVisitor method = super.visitMethod(access, name, descriptor, signature, exceptions);
                    if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE)) != 0) return method;
                    // One that has several gets the last of them on the outside.
                    for (Spot spot : list) {
                        if (!spot.method.equals(name) || !descriptor.contains(spot.signature)) continue;
                        method = spot.hook < 0 ? new Runner(method) : new Around(method, reader.getClassName(), access, descriptor, spot.hook, version);
                    }
                    return method;
                }
            }, ClassReader.EXPAND_FRAMES);
            return writer.toByteArray();
        } catch (Throwable error) {
            Quiet.trouble(error);
            return null;
        }
    }

    private static final class Runner extends MethodVisitor {
        Runner(MethodVisitor next) {
            super(Opcodes.ASM9, next);
        }

        @Override
        public void visitMethodInsn(int code, String owner, String name, String descriptor, boolean isInterface) {
            if (name.equals("run") && (owner.equals("java/lang/Runnable") || owner.equals("java/util/TimerTask"))) {
                super.visitInsn(Opcodes.DUP);
                super.visitMethodInsn(Opcodes.INVOKESTATIC, "netbridge/Hooks", "runs", "(Ljava/lang/Object;)V", false);
            }
            super.visitMethodInsn(code, owner, name, descriptor, isInterface);
        }
    }

    /**
     * Has a method look like this:
     *
     *     Object[] args = {a, b};
     *     Object state = Hooks.before(7, this, args);
     *     a = (A) args[0]; b = (B) args[1];
     *     if (Hooks.isResult(state)) return (R) Hooks.resultOf(state);
     *     try { … return (R) Hooks.after(result, 7, state, this, args); … }
     *     catch (Throwable error) { Hooks.failed(error, 7, state, this, args); throw error; }
     *
     * Three variables come after the parameters, and all that the method has are moved behind them.
     */
    private static final class Around extends MethodVisitor {
        private static final String HOOKS = "netbridge/Hooks", OBJECT = "java/lang/Object", ARGS = "[Ljava/lang/Object;";
        private static final int MORE = 3;

        private final String owner;
        private final boolean isStatic;
        private final Type[] types;
        private final Type result;
        private final int hook, version;
        /** Where the variables after the parameters begin: what the method runs on, its arguments, and the state. */
        private final int self, args, state;
        private final Label start = new Label(), end = new Label(), handler = new Label();

        Around(MethodVisitor next, String owner, int access, String descriptor, int hook, int version) {
            super(Opcodes.ASM9, next);
            this.owner = owner;
            isStatic = (access & Opcodes.ACC_STATIC) != 0;
            types = Type.getArgumentTypes(descriptor);
            result = Type.getReturnType(descriptor);
            this.hook = hook;
            this.version = version;
            int size = isStatic ? 0 : 1;
            for (Type type : types) size += type.getSize();
            self = size;
            args = size + 1;
            state = size + 2;
        }

        @Override
        public void visitCode() {
            super.visitCode();
            if (isStatic) super.visitInsn(Opcodes.ACONST_NULL);
            else super.visitVarInsn(Opcodes.ALOAD, 0);
            super.visitVarInsn(Opcodes.ASTORE, self);
            number(types.length);
            super.visitTypeInsn(Opcodes.ANEWARRAY, OBJECT);
            int at = isStatic ? 0 : 1;
            for (int i = 0; i < types.length; i++) {
                super.visitInsn(Opcodes.DUP);
                number(i);
                super.visitVarInsn(types[i].getOpcode(Opcodes.ILOAD), at);
                box(types[i]);
                super.visitInsn(Opcodes.AASTORE);
                at += types[i].getSize();
            }
            super.visitVarInsn(Opcodes.ASTORE, args);
            number(hook);
            super.visitVarInsn(Opcodes.ALOAD, self);
            super.visitVarInsn(Opcodes.ALOAD, args);
            super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "before", "(ILjava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;", false);
            super.visitVarInsn(Opcodes.ASTORE, state);
            at = isStatic ? 0 : 1;
            for (int i = 0; i < types.length; i++) {
                super.visitVarInsn(Opcodes.ALOAD, args);
                number(i);
                super.visitInsn(Opcodes.AALOAD);
                unbox(types[i]);
                super.visitVarInsn(types[i].getOpcode(Opcodes.ISTORE), at);
                at += types[i].getSize();
            }
            Label goOn = new Label();
            super.visitVarInsn(Opcodes.ALOAD, state);
            super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "isResult", "(Ljava/lang/Object;)Z", false);
            super.visitJumpInsn(Opcodes.IFEQ, goOn);
            super.visitVarInsn(Opcodes.ALOAD, state);
            super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "resultOf", "(Ljava/lang/Object;)Ljava/lang/Object;", false);
            giveBack();
            super.visitLabel(goOn);
            if (hasFrames()) {
                Object[] locals = new Object[types.length + (isStatic ? 0 : 1) + MORE];
                int i = 0;
                if (!isStatic) locals[i++] = owner;
                for (Type type : types) locals[i++] = frameOf(type);
                locals[i++] = OBJECT;
                locals[i++] = ARGS;
                locals[i] = OBJECT;
                super.visitFrame(Opcodes.F_NEW, locals.length, locals, 0, new Object[0]);
                // So that this frame and one that the method begins with are not in the same place.
                super.visitInsn(Opcodes.NOP);
            }
            super.visitLabel(start);
        }

        private boolean hasFrames() {
            return version >= Opcodes.V1_6;
        }

        /** Return what is on the stack as an object. */
        private void giveBack() {
            if (result.getSort() == Type.VOID) super.visitInsn(Opcodes.POP);
            else unbox(result);
            super.visitInsn(result.getOpcode(Opcodes.IRETURN));
        }

        private void number(int value) {
            if (value <= 5) super.visitInsn(Opcodes.ICONST_0 + value);
            else super.visitIntInsn(value <= Byte.MAX_VALUE ? Opcodes.BIPUSH : Opcodes.SIPUSH, value);
        }

        private static final String[] BOXES = {"", "Boolean", "Character", "Byte", "Short", "Integer", "Float", "Long", "Double"};

        private void box(Type type) {
            if (type.getSort() > Type.DOUBLE) return;
            String box = "java/lang/" + BOXES[type.getSort()];
            super.visitMethodInsn(Opcodes.INVOKESTATIC, box, "valueOf", "(" + type.getDescriptor() + ")L" + box + ";", false);
        }

        private void unbox(Type type) {
            if (type.getSort() > Type.DOUBLE) {
                if (!type.getInternalName().equals(OBJECT)) super.visitTypeInsn(Opcodes.CHECKCAST, type.getInternalName());
                return;
            }
            String box = "java/lang/" + BOXES[type.getSort()];
            super.visitTypeInsn(Opcodes.CHECKCAST, box);
            super.visitMethodInsn(Opcodes.INVOKEVIRTUAL, box, type.getClassName() + "Value", "()" + type.getDescriptor(), false);
        }

        private static Object frameOf(Type type) {
            switch (type.getSort()) {
                case Type.BOOLEAN: case Type.CHAR: case Type.BYTE: case Type.SHORT: case Type.INT: return Opcodes.INTEGER;
                case Type.FLOAT: return Opcodes.FLOAT;
                case Type.LONG: return Opcodes.LONG;
                case Type.DOUBLE: return Opcodes.DOUBLE;
                default: return type.getInternalName();
            }
        }

        private int moved(int variable) {
            return variable < self ? variable : variable + MORE;
        }

        @Override
        public void visitVarInsn(int code, int variable) {
            super.visitVarInsn(code, moved(variable));
        }

        @Override
        public void visitIincInsn(int variable, int by) {
            super.visitIincInsn(moved(variable), by);
        }

        @Override
        public void visitLocalVariable(String name, String descriptor, String signature, Label from, Label to, int variable) {
            super.visitLocalVariable(name, descriptor, signature, from, to, moved(variable));
        }

        @Override
        public void visitFrame(int kind, int count, Object[] locals, int stackCount, Object[] stack) {
            Object[] all = new Object[Math.max(self, count) + MORE];
            int at = 0, from = 0, to = 0;
            // One for each parameter, also if the method has no use for it anymore. A long takes two places.
            while (at < self) {
                Object one = from < count ? locals[from++] : Opcodes.TOP;
                all[to++] = one;
                at += one == Opcodes.LONG || one == Opcodes.DOUBLE ? 2 : 1;
            }
            all[to++] = OBJECT;
            all[to++] = ARGS;
            all[to++] = OBJECT;
            while (from < count) all[to++] = locals[from++];
            super.visitFrame(kind, to, all, stackCount, stack);
        }

        @Override
        public void visitInsn(int code) {
            if (code < Opcodes.IRETURN || code > Opcodes.RETURN) {
                super.visitInsn(code);
                return;
            }
            if (result.getSort() == Type.VOID) super.visitInsn(Opcodes.ACONST_NULL);
            else box(result);
            told("after", "(Ljava/lang/Object;ILjava/lang/Object;Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;");
            giveBack();
        }

        private void told(String what, String descriptor) {
            number(hook);
            super.visitVarInsn(Opcodes.ALOAD, state);
            super.visitVarInsn(Opcodes.ALOAD, self);
            super.visitVarInsn(Opcodes.ALOAD, args);
            super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, what, descriptor, false);
        }

        @Override
        public void visitMaxs(int stack, int locals) {
            super.visitLabel(end);
            super.visitTryCatchBlock(start, end, handler, "java/lang/Throwable");
            super.visitLabel(handler);
            if (hasFrames()) {
                Object[] all = new Object[self + MORE];
                java.util.Arrays.fill(all, Opcodes.TOP);
                all[self] = OBJECT;
                all[args] = ARGS;
                all[state] = OBJECT;
                super.visitFrame(Opcodes.F_NEW, all.length, all, 1, new Object[] {"java/lang/Throwable"});
            }
            super.visitInsn(Opcodes.DUP);
            told("failed", "(Ljava/lang/Throwable;ILjava/lang/Object;Ljava/lang/Object;[Ljava/lang/Object;)V");
            super.visitInsn(Opcodes.ATHROW);
            super.visitMaxs(stack, locals);
        }
    }
}
