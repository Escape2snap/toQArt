use fuqr::{
    generate_qart,
    matrix::Module,
    qart::WeightPixel,
    qr_code::{Mode, Version},
    QrOptions,
};
use image::{ImageBuffer, Rgb};
use ffmpeg::software::scaling::{context::Context, flag::Flags};
use ffmpeg_next as ffmpeg;
use std::fmt;
use std::io::{self, BufRead};
use std::path::Path;
use std::fs;
use std::panic;
use chrono::Local;
use serde::{Deserialize, Serialize};

// ===== Configuration Structure =====
#[derive(Deserialize, Serialize)]
struct Config {
    qart: QArtConfig,
    path: PathConfig,
}

#[derive(Deserialize, Serialize)]
struct QArtConfig {
    use_pattern: bool,
    use_color: bool,
    #[serde(default)]
    color_threshold: u8,
    #[serde(default)]
    use_color_tint: bool,
    #[serde(default)]
    tint_brightness: u8,
    qr_version: usize,
    x_aspect: usize,
    y_aspect: usize,
    pad_l: usize,
    pad_r: usize,
    content: String,
    threshold: u8,
}

#[derive(Deserialize, Serialize)]
struct PathConfig {
    input_path: String,
    output_path: String,
}

const FPS: u32 = 5;

/// Exit code used for invalid user input; the WebUI maps it to HTTP 400.
const EXIT_INVALID_INPUT: i32 = 2;
/// Exit code used for runtime failures.
const EXIT_FAILURE: i32 = 1;
/// Highest QR version accepted by fuqr (version 41 indexes out of bounds inside the crate).
const MAX_QR_VERSION: usize = 40;
/// Upper bound for the aspect ratio operands; the effective constraint is checked as a ratio.
const MAX_ASPECT: usize = 1_000_000;
/// Upper bound for the QR content, keeps the command line and the QR payload bounded.
const MAX_CONTENT_BYTES: usize = 4_000;

/// Distinguishes invalid input (exit code 2) from internal failures (exit code 1).
#[derive(Debug)]
enum AppError {
    Invalid(String),
    Internal(String),
}

impl AppError {
    fn invalid<S: Into<String>>(msg: S) -> Self {
        AppError::Invalid(msg.into())
    }

    fn internal<S: Into<String>>(msg: S) -> Self {
        AppError::Internal(msg.into())
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AppError::Invalid(msg) | AppError::Internal(msg) => write!(f, "{}", msg),
        }
    }
}

impl std::error::Error for AppError {}

/// Validates every user controlled value before it is used for allocation or indexing.
fn validate_qart_config(qart: &QArtConfig) -> Result<(), AppError> {
    if qart.qr_version < 1 || qart.qr_version > MAX_QR_VERSION {
        return Err(AppError::invalid(format!(
            "qr_version must be between 1 and {} (got {})",
            MAX_QR_VERSION, qart.qr_version
        )));
    }
    if qart.x_aspect < 1 || qart.x_aspect > MAX_ASPECT {
        return Err(AppError::invalid(format!(
            "x_aspect must be between 1 and {} (got {})",
            MAX_ASPECT, qart.x_aspect
        )));
    }
    if qart.y_aspect < 1 || qart.y_aspect > MAX_ASPECT {
        return Err(AppError::invalid(format!(
            "y_aspect must be between 1 and {} (got {})",
            MAX_ASPECT, qart.y_aspect
        )));
    }
    if qart.content.len() > MAX_CONTENT_BYTES {
        return Err(AppError::invalid(format!(
            "content is too long: {} bytes (max {} bytes)",
            qart.content.len(),
            MAX_CONTENT_BYTES
        )));
    }
    Ok(())
}

fn get_default_config() -> Config {
    Config {
        qart: QArtConfig {
            use_pattern: false,
            use_color: false,
            use_color_tint: false,
            tint_brightness: 64,
            color_threshold: 0,
            qr_version: 11,
            x_aspect: 1,
            y_aspect: 1,
            pad_l: 2,
            pad_r: 2,
            content: "Attention Is All You Need.".to_string(),
            threshold: 127,
        },
        path: PathConfig {
            input_path: "example/101798742.jpg".to_string(),
            output_path: "./toqart".to_string(),
        },
    }
}

fn create_config() -> Result<(), Box<dyn std::error::Error>> {
    let config_path = "toqart.toml";
    
    if Path::new(config_path).exists() {
        println!("[WARN] {} already exists. Skipping creation.", config_path);
        return Ok(());
    }
    
    let config = get_default_config();
    let toml_string = toml::to_string_pretty(&config)?;
    
    fs::write(config_path, toml_string)?;
    println!("[OK] Configuration file created: {}", config_path);
    Ok(())
}

fn parse_bool(s: &str) -> Result<bool, String> {
    match s.to_lowercase().as_str() {
        "true" | "1" | "yes" => Ok(true),
        "false" | "0" | "no" => Ok(false),
        _ => Err(format!("Invalid boolean value: {}", s)),
    }
}

fn parse_cli_args(args: &[String]) -> Result<(Option<String>, Config), String> {
    let mut config = get_default_config();
    let mut input_path: Option<String> = None;
    
    let mut i = 1;
    while i < args.len() {
        let arg = &args[i];
        
        if arg.starts_with("--") {
            let key = &arg[2..];
            
            match key {
                "help" => {
                    return Err("help".to_string());
                }
                "create-config" => {
                    return Err("create-config".to_string());
                }
                "use-pattern" => {
                    if i + 1 >= args.len() {
                        return Err("--use-pattern requires a value".to_string());
                    }
                    i += 1;
                    config.qart.use_pattern = parse_bool(&args[i])?;
                }
                "color" => {
                    if i + 1 >= args.len() {
                        return Err("--color requires a value".to_string());
                    }
                    i += 1;
                    config.qart.use_color = parse_bool(&args[i])?;
                }
                "color-threshold" => {
                    if i + 1 >= args.len() {
                        return Err("--color-threshold requires a value".to_string());
                    }
                    i += 1;
                    config.qart.color_threshold = args[i].parse()
                        .map_err(|_| "Invalid color-threshold".to_string())?;
                }
                "color-tint" => {
                    if i + 1 >= args.len() {
                        return Err("--color-tint requires a value".to_string());
                    }
                    i += 1;
                    config.qart.use_color_tint = parse_bool(&args[i])?;
                }
                "tint-brightness" => {
                    if i + 1 >= args.len() {
                        return Err("--tint-brightness requires a value".to_string());
                    }
                    i += 1;
                    config.qart.tint_brightness = args[i].parse()
                        .map_err(|_| "Invalid tint-brightness".to_string())?;
                }
                "qr-version" => {
                    if i + 1 >= args.len() {
                        return Err("--qr-version requires a value".to_string());
                    }
                    i += 1;
                    config.qart.qr_version = args[i].parse()
                        .map_err(|_| "Invalid qr-version".to_string())?;
                }
                "x-aspect" => {
                    if i + 1 >= args.len() {
                        return Err("--x-aspect requires a value".to_string());
                    }
                    i += 1;
                    config.qart.x_aspect = args[i].parse()
                        .map_err(|_| "Invalid x-aspect".to_string())?;
                }
                "y-aspect" => {
                    if i + 1 >= args.len() {
                        return Err("--y-aspect requires a value".to_string());
                    }
                    i += 1;
                    config.qart.y_aspect = args[i].parse()
                        .map_err(|_| "Invalid y-aspect".to_string())?;
                }
                "pad-l" => {
                    if i + 1 >= args.len() {
                        return Err("--pad-l requires a value".to_string());
                    }
                    i += 1;
                    config.qart.pad_l = args[i].parse()
                        .map_err(|_| "Invalid pad-l".to_string())?;
                }
                "pad-r" => {
                    if i + 1 >= args.len() {
                        return Err("--pad-r requires a value".to_string());
                    }
                    i += 1;
                    config.qart.pad_r = args[i].parse()
                        .map_err(|_| "Invalid pad-r".to_string())?;
                }
                "threshold" => {
                    if i + 1 >= args.len() {
                        return Err("--threshold requires a value".to_string());
                    }
                    i += 1;
                    config.qart.threshold = args[i].parse()
                        .map_err(|_| "Invalid threshold".to_string())?;
                }
                "content" => {
                    if i + 1 >= args.len() {
                        return Err("--content requires a value".to_string());
                    }
                    i += 1;
                    config.qart.content = args[i].clone();
                }
                "output-path" => {
                    if i + 1 >= args.len() {
                        return Err("--output-path requires a value".to_string());
                    }
                    i += 1;
                    config.path.output_path = args[i].clone();
                }
                _ => {
                    return Err(format!("Unknown option: {}", key));
                }
            }
        } else {
            // Positional argument (input file path)
            input_path = Some(arg.clone());
        }
        
        i += 1;
    }
    
    if let Some(path) = input_path {
        config.path.input_path = path;
    }
    
    Ok((None, config))
}

fn show_help() {
    println!("Usage: toqart [OPTIONS] [INPUT_FILE]");
    println!();
    println!("Options:");
    println!("  --use-pattern <BOOL>      Use pattern mode (true/false) [default: false]");
    println!("  --color <BOOL>             Preserve original image colors (true/false) [default: false]");
    println!("  --color-tint <BOOL>        Tinted dark mode – darken with hue (true/false) [default: false]");
    println!("  --tint-brightness <NUM>    Target brightness for tint mode (0-255) [default: 64]");
    println!("  --color-threshold <NUM>    Minimum grayscale to apply color/tint (0-255) [default: 0]");
    println!("  --qr-version <NUM>        QR code version (number) [default: 11]");
    println!("  --x-aspect <NUM>          X aspect ratio [default: 1]");
    println!("  --y-aspect <NUM>          Y aspect ratio [default: 1]");
    println!("  --pad-l <NUM>             Left padding [default: 2]");
    println!("  --pad-r <NUM>             Right padding [default: 2]");
    println!("  --content <TEXT>          QR code content [default: Attention Is All You Need.]");
    println!("  --threshold <NUM>         Gray threshold (0-255) used when weighting pixels [default: 127]");
    println!("  --output-path <PATH>      Output directory [default: ./toqart]");
    println!("  --create-config           Create default configuration file");
    println!("  --help                    Show this help message");
    println!();
    println!("Examples:");
    println!("  toqart ./image.png");
    println!("  toqart --qr-version 15 --output-path ./output ./image.jpg");
    println!("  toqart --content 'https://example.com' --pad-l 3 --pad-r 3 ./image.png");
}

fn main() {
    // Never leak panic payloads, absolute build paths or process ids to callers.
    panic::set_hook(Box::new(|info| {
        let location = match info.location() {
            Some(loc) => {
                let file = Path::new(loc.file())
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("unknown");
                format!("{}:{}", file, loc.line())
            }
            None => "unknown".to_string(),
        };
        eprintln!(
            "[ERROR] Internal error (panic at {}). Please report this issue.",
            location
        );
    }));

    match panic::catch_unwind(run) {
        Ok(Ok(())) => {}
        Ok(Err(AppError::Invalid(msg))) => {
            eprintln!("[ERROR] {}", msg);
            std::process::exit(EXIT_INVALID_INPUT);
        }
        Ok(Err(AppError::Internal(msg))) => {
            eprintln!("[ERROR] {}", msg);
            std::process::exit(EXIT_FAILURE);
        }
        Err(_) => std::process::exit(EXIT_FAILURE),
    }
}

fn run() -> Result<(), AppError> {
    // Check for command line arguments
    let args: Vec<String> = std::env::args().collect();

    if args.len() > 1 {
        match args[1].as_str() {
            "--help" => {
                show_help();
                return Ok(());
            }
            "--create-config" => {
                if let Err(e) = create_config() {
                    return Err(AppError::internal(format!("Failed to create config: {}", e)));
                }
                return Ok(());
            }
            _ => {}
        }
    }

    // Try to parse CLI arguments
    let mut config: Config = match parse_cli_args(&args) {
        Ok((_, cfg)) => cfg,
        Err(e) => {
            if e == "help" {
                show_help();
                return Ok(());
            } else if e == "create-config" {
                if let Err(err) = create_config() {
                    return Err(AppError::internal(format!("Failed to create config: {}", err)));
                }
                return Ok(());
            } else {
                return Err(AppError::invalid(format!(
                    "{} (use --help for usage information)",
                    e
                )));
            }
        }
    };

    // Try to load and merge with toqart.toml if it exists
    if let Ok(config_content) = fs::read_to_string("toqart.toml") {
        if let Ok(file_config) = toml::from_str::<Config>(&config_content) {
            if args.len() == 1 || args.iter().all(|a| !a.starts_with("--") && !a.ends_with(".mp4") && !a.ends_with(".avi") && !a.ends_with(".mov") && !a.ends_with(".mkv")) {
                config = file_config;
                println!("[OK] Configuration loaded from toqart.toml");
            }
        }
    }

    // Reject out-of-range parameters before any allocation or indexing happens.
    validate_qart_config(&config.qart)?;

    // Extract configuration values
    let use_pattern = config.qart.use_pattern;
    let use_color = config.qart.use_color;
    let qr_version = config.qart.qr_version;
    let x_aspect = config.qart.x_aspect;
    let y_aspect = config.qart.y_aspect;
    let pad_l = config.qart.pad_l;
    let pad_r = config.qart.pad_r;
    let qr_content = config.qart.content.clone();
    let threshold = config.qart.threshold;
    let color_threshold = config.qart.color_threshold;
    let use_color_tint = config.qart.use_color_tint;
    let tint_brightness = config.qart.tint_brightness;

    // Calculate dimensions with checked arithmetic: hostile input must not wrap
    // around and turn into a multi-gigabyte allocation or an endless loop.
    let qr_width = qr_version * 4 + 17;
    let pad_total = pad_l
        .checked_add(pad_r)
        .ok_or_else(|| AppError::invalid("pad_l + pad_r is too large"))?;
    let img_width = qr_width
        .checked_sub(pad_total)
        .filter(|width| *width >= 1)
        .ok_or_else(|| {
            AppError::invalid(format!(
                "pad_l + pad_r ({}) must be smaller than the QR width ({})",
                pad_total, qr_width
            ))
        })?;
    let img_height = img_width
        .checked_mul(y_aspect)
        .ok_or_else(|| AppError::invalid("y_aspect is too large"))?
        / x_aspect;
    if img_height < 1 || img_height > qr_width {
        return Err(AppError::invalid(format!(
            "aspect ratio x_aspect={} / y_aspect={} produces an image height of {} pixels, which must be between 1 and {} (the QR width)",
            x_aspect, y_aspect, img_height, qr_width
        )));
    }
    let img_height = img_height | 1;
    let diff = qr_width.saturating_sub(img_height);
    let pad_t = diff / 2;
    let pad_b = diff - pad_t;

    let video_path = if config.path.input_path.is_empty() {
        println!("[INFO] Please enter the video file path:");
        let stdin = io::stdin();
        let mut video_path = String::new();
        stdin
            .lock()
            .read_line(&mut video_path)
            .map_err(|e| AppError::internal(format!("Failed to read input: {}", e)))?;
        video_path.trim().to_string()
    } else {
        config.path.input_path.clone()
    };

    let output_dir = &config.path.output_path;
    if output_dir.is_empty() {
        return Err(AppError::invalid("output_path must not be empty"));
    }

    ffmpeg::init().map_err(|e| AppError::internal(format!("Failed to initialize FFmpeg: {}", e)))?;
    ffmpeg::log::set_level(ffmpeg::log::Level::Warning);
    fs::create_dir_all(output_dir).map_err(|e| {
        AppError::internal(format!(
            "Failed to create output directory '{}': {}",
            output_dir, e
        ))
    })?;

    let source_filename = Path::new(&video_path)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("output");

    let mut format_context = ffmpeg::format::input(&video_path).map_err(|e| {
        AppError::invalid(format!("Unable to open media file '{}': {}", video_path, e))
    })?;

    let stream = format_context
        .streams()
        .best(ffmpeg::media::Type::Video)
        .ok_or_else(|| AppError::invalid("No video stream found in the input file"))?;

    let video_stream_index = stream.index();

    let decoder_context = ffmpeg::codec::context::Context::from_parameters(stream.parameters())
        .map_err(|e| AppError::invalid(format!("Unsupported media file: {}", e)))?;
    let mut decoder = decoder_context
        .decoder()
        .video()
        .map_err(|e| AppError::invalid(format!("No decodable video stream: {}", e)))?;

    let mut scaler = Context::get(
        decoder.format(),
        decoder.width(),
        decoder.height(),
        ffmpeg::format::Pixel::RGB24,
        img_width as u32,
        img_height as u32,
        Flags::BILINEAR,
    )
    .map_err(|e| AppError::invalid(format!("Failed to create the scaler: {}", e)))?;

    let nth_frame = 30 / FPS;
    let mut frame_index = 0;

    let mut receive_and_process = |decoder: &mut ffmpeg::decoder::Video| -> Result<(), AppError> {
        let mut decoded = ffmpeg::frame::Video::empty();
        while decoder.receive_frame(&mut decoded).is_ok() {
            if frame_index % nth_frame == 0 {
                let mut rgb_frame = ffmpeg::frame::Video::empty();
                scaler
                    .run(&decoded, &mut rgb_frame)
                    .map_err(|e| AppError::internal(format!("Failed to scale a frame: {}", e)))?;
                save_qr_frame(
                    rgb_frame.data(0),
                    rgb_frame.stride(0),
                    frame_index,
                    output_dir,
                    source_filename,
                    use_pattern,
                    use_color,
                    use_color_tint,
                    tint_brightness,
                    color_threshold,
                    qr_version,
                    x_aspect,
                    y_aspect,
                    pad_l,
                    pad_r,
                    pad_t,
                    pad_b,
                    img_width,
                    img_height,
                    qr_width,
                    threshold,
                    &qr_content,
                )?;
            }
            frame_index += 1;
        }
        Ok(())
    };

    for (stream, packet) in format_context.packets() {
        if stream.index() != video_stream_index {
            continue;
        }
        match decoder.send_packet(&packet) {
            Ok(()) => {}
            // EAGAIN (11): the decoder is full, draining it below will make room.
            Err(ffmpeg::Error::Other { errno: 11 }) => {}
            Err(e) => {
                return Err(AppError::internal(format!(
                    "Failed to send a packet to the decoder: {}",
                    e
                )));
            }
        }
        receive_and_process(&mut decoder)?;
    }

    match decoder.send_eof() {
        Ok(()) => {}
        Err(ffmpeg::Error::Eof) | Err(ffmpeg::Error::Other { errno: 11 }) => {}
        Err(e) => {
            return Err(AppError::internal(format!(
                "Failed to flush the decoder: {}",
                e
            )));
        }
    }
    receive_and_process(&mut decoder)?;

    println!(
        "[INFO] Processing completed! QR code images have been saved to: {}",
        output_dir
    );
    Ok(())
}

fn save_qr_frame(
    frame: &[u8],
    frame_stride: usize,
    frame_index: u32,
    output_dir: &str,
    source_filename: &str,
    use_pattern: bool,
    use_color: bool,
    use_color_tint: bool,
    tint_brightness: u8,
    color_threshold: u8,
    qr_version: usize,
    x_aspect: usize,
    y_aspect: usize,
    pad_l: usize,
    pad_r: usize,
    pad_t: usize,
    pad_b: usize,
    img_width: usize,
    img_height: usize,
    qr_width: usize,
    threshold: u8,
    qr_content: &str,
) -> Result<(), AppError> {
    let mut weights = vec![WeightPixel::new(false, 0); qr_width * qr_width];
    let mut colors = vec![(0u8, 0u8, 0u8, 0u8); qr_width * qr_width];

    // Defensive check: a decoder may hand out a smaller buffer than requested.
    let required = img_height
        .saturating_sub(1)
        .saturating_mul(frame_stride)
        .saturating_add(img_width.saturating_mul(3));
    if frame.len() < required {
        return Err(AppError::internal(format!(
            "decoded frame is too small: {} bytes available, {} required",
            frame.len(),
            required
        )));
    }
    
    for y in 0..img_height {
        for x in 0..img_width {
            let offset = (y * frame_stride) + x * 3;
            let r = frame[offset];
            let g = frame[offset + 1];
            let b = frame[offset + 2];
            let gray = ((r as u16 + g as u16 + b as u16) / 3) as u8;

            let value = if use_pattern {
                if gray < threshold {
                    (x + y) % 6 != 0 || (img_width - 1 - x + y) % 6 != 0
                } else {
                    x % 6 == (y % 6) || x % 6 == (img_width - 1 - y) % 6
                }
            } else {
                gray < threshold
            };

            weights[(qr_width - 1 - (x + pad_l)) * qr_width + (y + pad_t)] =
                WeightPixel::new(value, 127);
            colors[(qr_width - 1 - (x + pad_l)) * qr_width + (y + pad_t)] = (r, g, b, gray);
        }
    }

    let qr_options = QrOptions::new()
        .mode(Some(Mode::Byte))
        .min_version(Version(qr_version))
        .strict_version(true)
        .strict_ecl(true);

    let qr_code = generate_qart(qr_content, &qr_options, &weights).map_err(|e| {
        AppError::invalid(format!(
            "content cannot be encoded in QR version {}: {:?}",
            qr_version, e
        ))
    })?;

    let margin = 2;
    let out_width = qr_width + 2 * margin;
    let img_buf = ImageBuffer::from_fn(out_width as u32, out_width as u32, |rot_x, rot_y| {
        let x = rot_y as usize;
        let y = out_width - 1 - rot_x as usize;

        if x < margin || y < margin || x > out_width - 1 - margin || y > out_width - 1 - margin {
            return Rgb([255, 255, 255]);
        }
        
        let qr_x = (x - margin) as usize;
        let qr_y = (y - margin) as usize;
        let module = qr_code.matrix.get(qr_x, qr_y);

        let in_image_area = qr_x >= pad_t
            && qr_x <= qr_width - 1 - pad_b
            && qr_y >= pad_l
            && qr_y <= qr_width - 1 - pad_r;

        let on = if (module.has(Module::TIMING) || module.has(Module::ALIGNMENT))
            && in_image_area
        {
            weights[(qr_y * qr_width) + qr_x].value().clone()
        } else {
            module.has(Module::ON)
        };

        let (cr, cg, cb, pixel_gray) = colors[(qr_y * qr_width) + qr_x];
        let image_on = pixel_gray < threshold;

        // Keep QR structure elements (finder, format, version) always black/white
        let is_structure = module.has(Module::FINDER)
            || module.has(Module::FORMAT)
            || module.has(Module::VERSION);

        let can_color = use_color && in_image_area && on && image_on
            && !is_structure && pixel_gray > color_threshold;

        let can_tint = use_color_tint && in_image_area && on && image_on
            && !is_structure && pixel_gray > color_threshold;

        if can_color {
            Rgb([cr, cg, cb])
        } else if can_tint {
            let factor = (tint_brightness as f32 / (pixel_gray.max(1) as f32)).min(1.0);
            Rgb([
                (cr as f32 * factor) as u8,
                (cg as f32 * factor) as u8,
                (cb as f32 * factor) as u8,
            ])
        } else if on {
            Rgb([0, 0, 0])
        } else {
            Rgb([255, 255, 255])
        }
    });

    let now = Local::now();
    
    let filename = format!(
        "{}_{}_{:02}{:02}{:02}_{:03}_{:02}_{:02}{:02}_{:02}{:02}_{:04}_{:05}.png",
        now.timestamp(),
        source_filename,
        if use_pattern { 1 } else { 0 },
        if use_color { 1 } else { 0 },
        if use_color_tint { 1 } else { 0 },
        tint_brightness,
        qr_version,
        x_aspect,
        y_aspect,
        pad_l,
        pad_r,
        threshold,
        frame_index
    );
    
    let filepath = format!("{}/{}", output_dir, filename);
    img_buf.save(&filepath).unwrap_or_else(|e| {
        eprintln!("[ERROR] Failed to save file {}: {}", filepath, e);
    });

    Ok(())
}
