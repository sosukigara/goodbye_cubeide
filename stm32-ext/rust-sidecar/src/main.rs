mod poll;
mod resolve;

use clap::{Parser, Subcommand};
use std::process::ExitCode;

#[derive(Parser)]
#[command(name = "stm32-sidecar", version, about = "Fast Rust sidecar for STM32 Studio")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Resolve DWARF symbols & RAM variable catalog from an STM32 ELF file
    Resolve(resolve::ResolveArgs),
    /// Poll watched STM32 RAM variables over SWD (zero-halt) and stream CSV
    Poll(poll::PollArgs),
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let code = match cli.command {
        Commands::Resolve(args) => resolve::run(args),
        Commands::Poll(args) => poll::run(args),
    };
    ExitCode::from(code as u8)
}
