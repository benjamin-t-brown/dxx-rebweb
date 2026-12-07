

/* This test is always false.  Use a non-trivial condition to
 * discourage external text scanners from recognizing that the block
 * is never compiled.  This is intended to encourage SCons to generate a new
 * test if any of the tools have changed their version identifier.
 */
#if 1 < -1
6b1124cb
// 'x86_64-w64-mingw32-g++' => 'x86_64-w64-mingw32-g++ (Rev5, Built by MSYS2 project) 16.1.0'
// 'x86_64-w64-mingw32-g++ -g -O2 -ftabstop=4 -Wall -Wformat=2 -Wextra -Wmissing-braces -Wmissing-include-dirs -Wuninitialized -Wundef -Wpointer-arith -Wcast-qual -Wmissing-declarations -Wvla -funsigned-char -fno-lto -mwindows -print-prog-name=as' => b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/as.exe'
// b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/as.exe' => 'GNU assembler (GNU Binutils) 2.46.1'
// 'x86_64-w64-mingw32-g++ -g -O2 -ftabstop=4 -Wall -Wformat=2 -Wextra -Wmissing-braces -Wmissing-include-dirs -Wuninitialized -Wundef -Wpointer-arith -Wcast-qual -Wmissing-declarations -Wvla -funsigned-char -fno-lto -mwindows -print-prog-name=ld' => b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/ld.exe'
// b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/ld.exe' => 'GNU ld (GNU Binutils) 2.46.1'

#endif

#define DXX_WORDS_BIGENDIAN 0
#define DXX_WORDS_NEED_ALIGNMENT 0
#define DXX_USE_OGL 1
#define DXX_USE_OGLES 0
#define DXX_USE_OGLES2 0
#define DXX_USE_DEBUG_MEMORY_ALLOCATOR 0
#define DXX_USE_EDITOR 0
#define DXX_USE_IPv6 1
#define DXX_USE_STEREOSCOPIC_RENDER 0
#define DXX_USE_MULTIPLAYER 1
#define DXX_USE_UDP 1
#define DXX_USE_TRACKER 1
#define _WIN32_WINNT 1536
#define DXX_USE_SDLIMAGE 1
#define DXX_USE_SDLMIXER 1
#define dxx_compiler_attribute_error(M) __attribute__((__error__(M)))
#define dxx_compiler_attribute_always_inline() [[gnu::always_inline]]
#define dxx_compiler_attribute_cold [[gnu::cold]]
#define dxx_compiler_attribute_format_arg(A) __attribute__((format_arg(A)))
#define dxx_compiler_attribute_format_printf(A,B) __attribute__((format(printf,A,B)))
#define dxx_compiler_attribute_nonnull(...) __attribute__((nonnull __VA_ARGS__))
#define dxx_compiler_attribute_used __attribute__((used))
#define dxx_compiler_attribute_unused __attribute__((unused))

/* C++23 explicit object member function */

struct test_explicit_20object_20member_20function_base
{
	const signed int r;
	template <typename Self>
		constexpr auto f1(this Self &self, int a) -> decltype(self.r) { return self.r + a; }
	constexpr auto f2(this auto &self, int b) -> decltype(self.r) { return self.r + b; }
};

struct test_explicit_20object_20member_20function_derived : test_explicit_20object_20member_20function_base
{
	const unsigned long r;
};

template <typename actual_type, typename expected_type>
struct test_explicit_20object_20member_20function_require_same_type;

template <typename T>
struct test_explicit_20object_20member_20function_require_same_type<T, T> {};

/* C++23 static operator() */

struct test_static_20operator_28_29
{
	static void operator()()
	{
	}
};

/* C++20 class template argument deduction */

struct Outer_test_class_20template_20argument_20deduction
{
	template <typename byte_type>
	struct Inner
	{
		constexpr Inner(byte_type &)
		{
		}
	};
	/* <gcc-12 does not allow declaring a deduction guide in the immediately
	 * enclosing scope:
```
error: deduction guide 'Outer_test_class_20template_20argument
_20deduction::Inner(byte_type&) -> Outer_test_class_20template_20argument_20deduction::Inner<byte_type>' must be declared at namespace scope
```
	 */
	template <typename byte_type>
		Inner(byte_type &) -> Inner<byte_type>;
};

/* C++20 abbreviated function templates */

void f_test_abbreviated_20function_20templates(auto &&)
{
}

/* C++20 explicitly defaulted operator== */

struct A_test_explicitly_20defaulted_20operator_3d_3d
{
	int a;
	constexpr bool operator==(const A_test_explicitly_20defaulted_20operator_3d_3d &) const = default;
};

/* C++20 std::make_unique_for_overwrite */

#include <memory>

/* C++20 requires clause */

template <typename T>
requires(sizeof(T) >= 1)
void f_test_requires_20clause(T)
{
}

/* C++20 std::ranges */

#include <algorithm>
#include <ranges>

struct test_borrowed_range
{
	int *begin() { return nullptr; }
	int *end() { return nullptr; }
};

template <>
constexpr bool std::ranges::enable_borrowed_range<test_borrowed_range> = true;

template <std::ranges::range R>
static void requires_range(R &) {}

template <std::ranges::input_range R>
static void requires_input_range(R &) {}

template <std::ranges::borrowed_range R>
static void requires_borrowed_range(R &&) {}

/* C++20 std::span */

#include <span>

void sd_test_std_3a_3aspan(std::span<const char>);
void ss_test_std_3a_3aspan(std::span<const char, 2>);

void sd_test_std_3a_3aspan(std::span<const char>)
{
}

void ss_test_std_3a_3aspan(std::span<const char, 2>)
{
}

/* C++17 constexpr if */

template <bool b>
int f_test_constexpr_20if()
{
	if constexpr (b)
		return 1;
	else
		return 0;
}

/* C++17 fold expressions */

static inline void g_test_fold_20expressions(int) {}
template <int... i>
void f_test_fold_20expressions()
{
	(g_test_fold_20expressions(i), ...);
	(g_test_fold_20expressions(i), ..., (void)0);
	((void)0, ..., g_test_fold_20expressions(i));
}

/* C++17 attribute [[fallthrough]] */

static inline void f_test_attribute_20_5b_5bfallthrough_5d_5d() {}

/* C++17 attribute [[nodiscard]] */

[[nodiscard]]
static int f_test_attribute_20_5b_5bnodiscard_5d_5d()
{
	return 0;
}

/* C++14 template variables */

template <unsigned U_test_template_20variables>
int a_test_template_20variables = U_test_template_20variables + 1;

/* C++14 std::exchange */

#include <utility>

/* C++14 std::index_sequence */

#include <utility>

/* C++14 std::make_unique */

#include <memory>

/* C++11 std::addressof */

#include <memory>

/* C++11 constexpr */

struct test_constexpr {};
static constexpr test_constexpr get_test_constexpr(){return {};}

/* C++11 nullptr */

#include <cstddef>
std::nullptr_t test_nullptr1 = nullptr;
int *test_nullptr2 = nullptr;

/* C++11 explicit operator bool */

struct test_explicit_20operator_20bool {
	explicit operator bool();
};

/* C++11 explicitly deleted functions */

void b_test_explicitly_20deleted_20functions(int c) = delete;

/* C++11 template aliases */

using test_template_20aliases_typedef = int;
template <typename>
struct test_template_20aliases_struct;
template <typename T>
using test_template_20aliases_alias = test_template_20aliases_struct<T>;

/* C++11 trailing function return type */

auto test_trailing_20function_20return_20type()->int;

/* C++11 class scope static constexpr assignment */

struct test_class_20scope_20static_20constexpr_20assignment_instance {
};
struct test_class_20scope_20static_20constexpr_20assignment_container {
	static constexpr test_class_20scope_20static_20constexpr_20assignment_instance a = {};
};

/* C++11 braced base class initialization */

struct test_braced_20base_20class_20initialization_base {
	int a;
};
struct test_braced_20base_20class_20initialization_derived : test_braced_20base_20class_20initialization_base {
	test_braced_20base_20class_20initialization_derived(int e) : test_braced_20base_20class_20initialization_base{e} {}
};

/* C++11 std::array */

#include <array>

/* C++11 std::begin(), std::end() */

#include <array>

/* C++11 range-based for */

#include "compiler-range_for.h"

/* C++11 <type_traits> */

#include <type_traits>

/* C++11 std::unordered_map::emplace */

#include <unordered_map>

/* C++11 reference qualified methods */

struct test_reference_20qualified_20methods {
	int a()const &{return 1;}
	int a()const &&{return 2;}
};

/* C++11 inheriting constructors */

/* Test for bug where clang + libc++ + constructor inheritance causes a
 * compilation failure when returning nullptr.
 *
 * Works: gcc
 * Works: clang + gcc libstdc++
 * Works: old clang + old libc++ (cutoff date unknown).
 * Works: new clang + new libc++ + unique_ptr<T>
 * Fails: new clang + new libc++ + unique_ptr<T[]> (v3.6.0 confirmed broken).

memory:2676:32: error: no type named 'type' in 'std::__1::enable_if<false, std::__1::unique_ptr<int [], std::__1::default_delete<int []> >::__nat>'; 'enable_if' cannot be used to disable this declaration
            typename enable_if<__same_or_less_cv_qualified<_Pp, pointer>::value, __nat>::type = __nat()) _NOEXCEPT
                               ^~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
.sconf_temp/conftest_43.cpp:26:11: note: in instantiation of member function 'std::__1::unique_ptr<int [], std::__1::default_delete<int []> >::unique_ptr' requested here
        using B::B;
                 ^
.sconf_temp/conftest_43.cpp:30:2: note: while substituting deduced template arguments into function template 'I' [with _Pp = I]
        return nullptr;
        ^
 */
#include <memory>
class Itest_inheriting_20constructors : std::unique_ptr<int[]>
{
public:
	typedef std::unique_ptr<int[]> btest_inheriting_20constructors;
	using btest_inheriting_20constructors::btest_inheriting_20constructors;
};
Itest_inheriting_20constructors atest_inheriting_20constructors();
Itest_inheriting_20constructors atest_inheriting_20constructors()
{
	return nullptr;
}


#undef main	/* avoid -Dmain=SDL_main from libSDL (and, on some platforms, from libSDL2) */

int main(int argc,char**argv)
{
	(void)argc;(void)argv;
/* C++23 explicit object member function */
{
	constexpr test_explicit_20object_20member_20function_base cb{1};
	static_assert(cb.f1(1) == 2);
	static_assert(cb.f2(2) == 3);
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(cb.f1(1)), signed int>));
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(cb.f2(2)), signed int>));
	test_explicit_20object_20member_20function_base mb{3};
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(mb.f1(1)), signed int>));
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(mb.f2(2)), signed int>));
	constexpr test_explicit_20object_20member_20function_derived cd{{5}, 9};
/* Check that the explicit object parameter type deduces to `test_explicit_20object_20member_20function_derived`, as
 * the standard requires.  If it deduces correctly, then the called method will
 * use `test_explicit_20object_20member_20function_derived::r`, rather than `test_explicit_20object_20member_20function_base::r`, resulting in (9 + 1)
 * and (9 + 2) as return values.
 */
	static_assert(cd.f1(1) == 10);
	static_assert(cd.f2(2) == 11);
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(cd.f1(1)), unsigned long>));
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(cd.f2(2)), unsigned long>));
	test_explicit_20object_20member_20function_derived md{{3}, 11};
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(md.f1(1)), unsigned long>));
	static_cast<void>(sizeof(test_explicit_20object_20member_20function_require_same_type<decltype(md.f2(2)), unsigned long>));
}

/* C++20 abbreviated function templates */
{
	f_test_abbreviated_20function_20templates(0);
	f_test_abbreviated_20function_20templates(0u);
	f_test_abbreviated_20function_20templates("");
	f_test_abbreviated_20function_20templates(nullptr);
}

/* C++20 explicitly defaulted operator== */
{
	constexpr A_test_explicitly_20defaulted_20operator_3d_3d a1{0};
	constexpr A_test_explicitly_20defaulted_20operator_3d_3d a2{0};
	static_assert(a1 == a2);
	static_assert(!(a1 != a2));
}

/* C++20 std::make_unique_for_overwrite */
{
	std::make_unique_for_overwrite<int>();
	std::make_unique_for_overwrite<int[]>(1);
}

/* C++20 requires clause */
{
	f_test_requires_20clause('a');
}

/* C++20 std::ranges */
{
	int a[3]{1, 2, 3};
	int b[2]{4, 5};
	const std::ranges::subrange c(b);
	const std::ranges::subrange<int *> c2(b);
	(void)c2;
	const auto m{[](int i) { return i * 2; }};
	(void)(std::ranges::find(a, argc) == a);
	(void)(std::ranges::find(a, argc, m) == a);
	(void)(std::ranges::find(std::ranges::begin(b), std::ranges::end(b), argc) == a);
	(void)(std::ranges::find(std::ranges::begin(b), std::ranges::end(b), argc, m) == a);
	const auto predicate{[](int i) { return i == 3; }};
	(void)(std::ranges::find_if(b, predicate) == b);
	(void)(std::ranges::find_if(std::ranges::begin(b), std::ranges::end(b), predicate) == b);
	(void)(std::ranges::remove_if(b, predicate).begin() == b);
	(void)(std::ranges::equal_range(b, int{4}, {}).begin() == b);
	requires_range(a);
	requires_input_range(a);
	requires_borrowed_range(a);
	requires_borrowed_range(test_borrowed_range{});
	return 0;
}

/* C++20 std::span */
{
	sd_test_std_3a_3aspan("ab");
	ss_test_std_3a_3aspan("a");
}

/* C++17 constexpr if */
{
	f_test_constexpr_20if<false>();
}

/* C++17 fold expressions */
{
	f_test_fold_20expressions<0, 1, 2, 3>();
}

/* C++17 structured binding declarations */
{
	int a_test_structured_20binding_20declarations[2] = {0, 1};
	auto &&[b_test_structured_20binding_20declarations, c_test_structured_20binding_20declarations] = a_test_structured_20binding_20declarations;
	(void)b_test_structured_20binding_20declarations;
	(void)c_test_structured_20binding_20declarations;
}

/* C++17 attribute [[fallthrough]] */
{
	switch (argc)
	{
		case 1:
			f_test_attribute_20_5b_5bfallthrough_5d_5d();
			[[fallthrough]];
		case 2:
			f_test_attribute_20_5b_5bfallthrough_5d_5d();
			break;
	}
}

/* C++17 attribute [[nodiscard]] */
{
	auto i_test_attribute_20_5b_5bnodiscard_5d_5d = f_test_attribute_20_5b_5bnodiscard_5d_5d();
	(void)i_test_attribute_20_5b_5bnodiscard_5d_5d;
}

/* C++14 std::exchange */
{
	argc |= std::exchange(argc, 5);
}

/* C++14 std::index_sequence */
{
	std::integer_sequence<int, 0> integer_test_std_3a_3aindex_5fsequence = std::make_integer_sequence<int, 1>();
	(void)integer_test_std_3a_3aindex_5fsequence;
	std::index_sequence<0> index_test_std_3a_3aindex_5fsequence = std::make_index_sequence<1>();
	(void)index_test_std_3a_3aindex_5fsequence;
}

/* C++14 std::make_unique */
{
	std::make_unique<int>(0);
	std::make_unique<int[]>(1);
}

/* C++11 std::addressof */
{
	struct A_test_std_3a_3aaddressof
	{
		void operator&() = delete;
	};
	A_test_std_3a_3aaddressof i_test_std_3a_3aaddressof;
	(void)std::addressof(i_test_std_3a_3aaddressof);
}

/* C++11 constexpr */
{
	get_test_constexpr();
}

/* C++11 nullptr */
{
	test_nullptr2 = test_nullptr1;
}

/* C++11 explicitly deleted functions */
{
	struct A_test_explicitly_20deleted_20functions
	{
		void a(int b) = delete;
	};
	A_test_explicitly_20deleted_20functions i_test_explicitly_20deleted_20functions;
	(void)i_test_explicitly_20deleted_20functions;
}

/* C++11 template aliases */
{
	test_template_20aliases_struct<int> *a = nullptr;
	test_template_20aliases_alias<int> *b = a;
	test_template_20aliases_typedef *c = nullptr;
	(void)b;
	(void)c;
}

/* C++11 std::array */
{
	std::array<int,2>b;
	b[0]=1;
}

/* C++11 std::begin(), std::end() */
{
	char ac[1];
	std::array<char, 1> as;
	{
		auto s = std::begin(ac);
		(void)s;
	}
	{
		auto s = std::begin(as);
		(void)s;
	}
	{
		auto s = std::end(ac);
		(void)s;
	}
	{
		auto s = std::end(as);
		(void)s;
	}

}

/* C++11 range-based for */
{
	int b[2];
	range_for(int&c,b)c=0;
}

/* C++11 <type_traits> */
{
	typename std::conditional<sizeof(argc) == sizeof(int),int,long>::type a = 0;
	typename std::conditional<sizeof(argc) != sizeof(int),int,long>::type b = 0;
	(void)a;
	(void)b;
}

/* C++11 std::unordered_map::emplace */
{
	std::unordered_map<int,int> m;
	m.emplace(0, 0);
}

/* C++11 reference qualified methods */
{
	test_reference_20qualified_20methods a;
	auto b = a.a() != test_reference_20qualified_20methods().a();
	(void)b;
}

/* C++11 inheriting constructors */
{
	Itest_inheriting_20constructors i = atest_inheriting_20constructors();
	(void)i;
}

;
}

