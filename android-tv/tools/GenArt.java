import java.awt.*;
import java.awt.geom.*;
import java.awt.image.BufferedImage;
import java.io.File;
import javax.imageio.ImageIO;

/**
 * Generates Trail Live TV launcher icons, adaptive foregrounds, splash mark,
 * and Android TV Leanback banner PNGs at build time (zero external deps).
 */
public class GenArt {
    private static final Color BG_DEEP = new Color(5, 9, 18);
    private static final Color BG_CARD = new Color(11, 21, 40);
    private static final Color CORAL = new Color(229, 83, 75);
    private static final Color SKY = new Color(56, 189, 248);
    private static final Color AMBER = new Color(245, 158, 11);
    private static final Color EMERALD = new Color(16, 185, 129);
    private static final Color INDIGO = new Color(129, 140, 248);
    private static final Color WHITE = new Color(248, 250, 252);
    private static final Color MUTED = new Color(148, 163, 184);

    public static void main(String[] args) throws Exception {
        if (args.length < 1) {
            System.err.println("Usage: GenArt <res-dir>");
            System.exit(1);
        }
        File resDir = new File(args[0]);

        int[][] densities = {
            {48, 108},  // mdpi
            {72, 162},  // hdpi
            {96, 216},  // xhdpi
            {144, 324}, // xxhdpi
            {192, 432}, // xxxhdpi
        };
        String[] names = {"mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"};

        for (int i = 0; i < names.length; i++) {
            File dir = new File(resDir, "mipmap-" + names[i]);
            dir.mkdirs();
            writePng(renderIcon(densities[i][0], false), new File(dir, "ic_launcher.png"));
            writePng(renderIcon(densities[i][0], true), new File(dir, "ic_launcher_round.png"));
            writePng(renderForeground(densities[i][1]), new File(dir, "ic_launcher_foreground.png"));
        }

        File drawXhdpi = new File(resDir, "drawable-xhdpi");
        drawXhdpi.mkdirs();
        writePng(renderBanner(320, 180), new File(drawXhdpi, "banner.png"));
        writePng(renderSplashMark(256), new File(drawXhdpi, "splash_mark.png"));

        File drawXxhdpi = new File(resDir, "drawable-xxhdpi");
        drawXxhdpi.mkdirs();
        writePng(renderBanner(640, 360), new File(drawXxhdpi, "banner.png"));
        writePng(renderSplashMark(384), new File(drawXxhdpi, "splash_mark.png"));
    }

    private static Graphics2D prep(BufferedImage img) {
        Graphics2D g = img.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
        g.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        return g;
    }

    private static void drawConstellation(Graphics2D g, double cx, double cy, double scale) {
        double[][] pts = {
            {0, 0},
            {-0.58, -0.34},
            {0.56, -0.38},
            {0.64, 0.30},
            {-0.46, 0.50},
            {0.08, -0.66},
        };
        Color[] colors = {CORAL, SKY, AMBER, EMERALD, INDIGO, SKY};
        double[] radii = {0.22, 0.13, 0.125, 0.13, 0.12, 0.095};

        // Subtle outer sonar ring
        g.setStroke(new BasicStroke((float) (scale * 0.032)));
        g.setColor(new Color(56, 189, 248, 85));
        g.draw(new Ellipse2D.Double(cx - scale * 0.82, cy - scale * 0.82, scale * 1.64, scale * 1.64));

        // Connecting edges from hub + cross-links
        g.setStroke(new BasicStroke((float) (scale * 0.045), BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND));
        int[][] edges = {{0, 1}, {0, 2}, {0, 3}, {0, 4}, {0, 5}, {1, 5}, {2, 3}};
        for (int[] e : edges) {
            double x1 = cx + pts[e[0]][0] * scale;
            double y1 = cy + pts[e[0]][1] * scale;
            double x2 = cx + pts[e[1]][0] * scale;
            double y2 = cy + pts[e[1]][1] * scale;
            g.setColor(e[0] == 0 ? new Color(148, 179, 214, 150) : new Color(56, 189, 248, 95));
            g.draw(new Line2D.Double(x1, y1, x2, y2));
        }

        // Glow + nodes
        for (int i = pts.length - 1; i >= 0; i--) {
            double nx = cx + pts[i][0] * scale;
            double ny = cy + pts[i][1] * scale;
            double r = radii[i] * scale;

            RadialGradientPaint glow = new RadialGradientPaint(
                    new Point2D.Double(nx, ny), (float) (r * 2.2),
                    new float[]{0f, 1f},
                    new Color[]{new Color(colors[i].getRed(), colors[i].getGreen(), colors[i].getBlue(), 120),
                            new Color(colors[i].getRed(), colors[i].getGreen(), colors[i].getBlue(), 0)});
            g.setPaint(glow);
            g.fill(new Ellipse2D.Double(nx - r * 2.2, ny - r * 2.2, r * 4.4, r * 4.4));

            g.setColor(colors[i]);
            g.fill(new Ellipse2D.Double(nx - r, ny - r, r * 2, r * 2));

            if (i == 0) {
                g.setColor(WHITE);
                double ir = r * 0.34;
                g.fill(new Ellipse2D.Double(nx - ir, ny - ir, ir * 2, ir * 2));
            }
        }
    }

    private static BufferedImage renderIcon(int size, boolean round) {
        BufferedImage img = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = prep(img);
        if (round) {
            g.setClip(new Ellipse2D.Double(0, 0, size, size));
        } else {
            g.setClip(new RoundRectangle2D.Double(0, 0, size, size, size * 0.22, size * 0.22));
        }
        g.setPaint(new RadialGradientPaint(
                new Point2D.Float(size * 0.5f, size * 0.45f), size * 0.7f,
                new float[]{0f, 1f}, new Color[]{BG_CARD, BG_DEEP}));
        g.fillRect(0, 0, size, size);
        drawConstellation(g, size * 0.5, size * 0.5, size * 0.42);
        g.dispose();
        return img;
    }

    private static BufferedImage renderForeground(int size) {
        BufferedImage img = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = prep(img);
        drawConstellation(g, size * 0.5, size * 0.5, size * 0.31);
        g.dispose();
        return img;
    }

    private static BufferedImage renderSplashMark(int size) {
        BufferedImage img = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = prep(img);
        drawConstellation(g, size * 0.5, size * 0.5, size * 0.43);
        g.dispose();
        return img;
    }

    private static BufferedImage renderBanner(int w, int h) {
        BufferedImage img = new BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = prep(img);
        g.setPaint(new GradientPaint(0, 0, BG_CARD, w, h, BG_DEEP));
        g.fillRect(0, 0, w, h);

        // Subtle nebula accent on left
        RadialGradientPaint neb = new RadialGradientPaint(
                new Point2D.Float(w * 0.24f, h * 0.5f), h * 0.65f,
                new float[]{0f, 1f},
                new Color[]{new Color(56, 189, 248, 45), new Color(56, 189, 248, 0)});
        g.setPaint(neb);
        g.fillRect(0, 0, w, h);

        drawConstellation(g, w * 0.24, h * 0.50, h * 0.36);

        float titleSize = h * 0.24f;
        g.setFont(new Font(Font.SANS_SERIF, Font.BOLD, Math.round(titleSize)));
        float tx = w * 0.46f;
        float ty = h * 0.51f;
        g.setColor(WHITE);
        g.drawString("Trail ", tx, ty);
        float trailW = g.getFontMetrics().stringWidth("Trail ");
        g.setColor(CORAL);
        g.drawString("Live", tx + trailW, ty);

        g.setFont(new Font(Font.SANS_SERIF, Font.PLAIN, Math.round(h * 0.105f)));
        g.setColor(MUTED);
        g.drawString("LIVE MEMORY MAP", tx, ty + h * 0.18f);

        // Live green dot badge
        float dy = ty + h * 0.145f;
        g.setColor(EMERALD);
        g.fill(new Ellipse2D.Double(tx + g.getFontMetrics().stringWidth("LIVE MEMORY MAP") + h * 0.05, dy - h * 0.035, h * 0.06, h * 0.06));

        g.dispose();
        return img;
    }

    private static void writePng(BufferedImage img, File out) throws Exception {
        ImageIO.write(img, "png", out);
    }
}
