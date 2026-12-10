fn helper(value: i32) -> i32 { value }

fn run(callback: fn()) -> i32 {
    callback();
    helper(1)
}
