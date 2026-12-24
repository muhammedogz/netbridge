package shop;

import java.io.ByteArrayOutputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.Enumeration;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;
import netbridge.asm.ClassReader;
import netbridge.asm.ClassVisitor;
import netbridge.asm.ClassWriter;
import netbridge.asm.MethodVisitor;
import netbridge.asm.Opcodes;

/** `FaultWeaver <jar> <copy>` makes an agent whose methods can be told to fail, and prints their names. */
public final class FaultWeaver {
    private static int count;

    private FaultWeaver() {
    }

    public static void main(String[] args) throws Exception {
        try (ZipFile from = new ZipFile(args[0]); ZipOutputStream to = new ZipOutputStream(new FileOutputStream(args[1]))) {
            for (Enumeration<? extends ZipEntry> all = from.entries(); all.hasMoreElements(); ) {
                ZipEntry entry = all.nextElement();
                if (entry.isDirectory()) continue;
                String name = entry.getName();
                byte[] data = read(from.getInputStream(entry));
                boolean isOurs = name.startsWith("netbridge/") && !name.startsWith("netbridge/asm/") && name.endsWith(".class");
                put(to, name, isOurs ? woven(data) : data);
            }
            put(to, "netbridge/Fault.class", read(FaultWeaver.class.getResourceAsStream("/netbridge/Fault.class")));
        }
    }

    private static byte[] read(InputStream in) throws Exception {
        ByteArrayOutputStream all = new ByteArrayOutputStream();
        byte[] data = new byte[8192];
        for (int size; (size = in.read(data)) >= 0; ) all.write(data, 0, size);
        in.close();
        return all.toByteArray();
    }

    private static void put(ZipOutputStream to, String name, byte[] data) throws Exception {
        to.putNextEntry(new ZipEntry(name));
        to.write(data);
        to.closeEntry();
    }

    private static byte[] woven(byte[] code) {
        ClassReader reader = new ClassReader(code);
        String type = reader.getClassName().replaceFirst("netbridge/", "");
        ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_MAXS);
        reader.accept(new ClassVisitor(Opcodes.ASM9, writer) {
            @Override
            public MethodVisitor visitMethod(int access, String name, String descriptor, String signature, String[] exceptions) {
                MethodVisitor next = super.visitMethod(access, name, descriptor, signature, exceptions);
                if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_SYNTHETIC)) != 0) return next;
                int number = ++count;
                System.out.println(type + "." + name + descriptor.replaceFirst("\\).*", ")"));
                return new MethodVisitor(Opcodes.ASM9, next) {
                    @Override
                    public void visitCode() {
                        super.visitCode();
                        super.visitIntInsn(Opcodes.SIPUSH, number);
                        super.visitMethodInsn(Opcodes.INVOKESTATIC, "netbridge/Fault", "at", "(I)V", false);
                    }
                };
            }
        }, 0);
        return writer.toByteArray();
    }
}
