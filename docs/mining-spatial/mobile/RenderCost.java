import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Locale;
import java.util.stream.Stream;

/** Sample cumulative process CPU for the unmodified A renderer and its descendants. */
class RenderCost {
    public static void main(String[] args) throws Exception {
        Path fixtures = Path.of(args[0]).toAbsolutePath();
        Path run = Files.createTempDirectory(fixtures, "render-cost-");
        for (int id = 201; id <= 203; id++) {
            var builder = new ProcessBuilder("node", "ops/scripts/render-mining.mjs", "--input",
                    fixtures.resolve(id + ".wav").toString(), "--output", run.resolve(id + ".wav").toString(), "--eq", "off");
            builder.environment().put("MINING_RENDER_LOCK_DIR", run.toString());
            builder.redirectError(ProcessBuilder.Redirect.INHERIT);
            builder.redirectOutput(run.resolve(id + ".json").toFile());
            var cpu = new HashMap<Long, Long>();
            long start = System.nanoTime();
            Process child = builder.start();
            do {
                try (var tree = Stream.concat(Stream.of(child.toHandle()), child.descendants())) {
                    tree.forEach(p -> p.info().totalCpuDuration().ifPresent(d ->
                            cpu.merge(p.pid(), d.toNanos(), Math::max)));
                }
                Thread.sleep(25);
            } while (child.isAlive());
            if (child.waitFor() != 0) throw new IOException("Renderer failed");
            System.out.printf(Locale.ROOT, "%d wallMs=%.2f sampledCpuMs=%.2f observedPids=%d%n",
                    id, (System.nanoTime()-start)/1e6, cpu.values().stream().mapToLong(t -> t).sum()/1e6, cpu.size());
        }
    }
}
